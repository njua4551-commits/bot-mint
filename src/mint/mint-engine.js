/**
 * MintEngine — el corazón fusionado
 * ---------------------------------
 * Combina lo mejor de sniper-ultra (panel) y monad-nft-sniper (backend):
 *
 * • Simulación pre-vuelo con TODAS las variantes de ABI conocidas
 *   (mint / publicMint / claim / whitelistMint / mintAllowlist / safeMint...)
 * • Ejecución paralela masiva (concurrencia hasta MAX_CONCURRENCY = 15)
 * • Boost dinámico de gas basado en feeData (INSTANT = 2x fee, 2.5x tip)
 * • 5 modos: monitor, informative, ultra-fast, instant, mirror
 * • Reintentos con backoff exponencial
 * • Verificación de balance antes de mintear (no gasta gas si no alcanza)
 * • Monitor loop (chequeo cada 2s hasta que el mint abra)
 * • Mirror Mint con soporte real de mempool (WS) + fallback Transfer
 */

'use strict';

const { ethers } = require('ethers');
const { emit, short, broadcast } = require('../util/logger');

const DEFAULT_MINT_ABI = [
  'function mint(uint32 qty, uint32 limit, bytes32[] calldata proof, uint256 timestamp, bytes calldata signature) payable external',
  'function mint(uint256 qty, bytes32[] calldata proof) payable external',
  'function mint(uint256 qty) payable external',
  'function publicMint(uint256 qty) payable external',
  'function mint() payable external',
  'function claim(uint256 qty, bytes32[] calldata proof) payable external',
  'function safeMint(uint256 qty) payable external',
  'function whitelistMint(uint256 qty, bytes32[] calldata proof) payable external',
  'function mintAllowlist(uint256 qty, bytes32[] calldata proof) payable external',
  // Availability checks (view)
  'function mintActive() view returns (bool)',
  'function isMintActive() view returns (bool)',
  'function hasStarted() view returns (bool)',
  'function saleIsActive() view returns (bool)',
  'function publicSaleActive() view returns (bool)',
  'function presaleActive() view returns (bool)',
  'function paused() view returns (bool)',
  'function totalSupply() view returns (uint256)',
  'function maxSupply() view returns (uint256)',
  // ERC721 Transfer (para Mirror Mint fallback)
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)'
];

const AVAILABILITY_CHECKS = [
  'mintActive', 'isMintActive', 'hasStarted',
  'saleIsActive', 'publicSaleActive', 'presaleActive'
];

class MintEngine {
  constructor({ networkConfig, provider, wsProvider = null, opts = {} }) {
    this.net = networkConfig;
    this.provider = provider;
    this.wsProvider = wsProvider;
    this.opts = {
      maxConcurrency: parseInt(process.env.MAX_CONCURRENCY || '15', 10),
      instantFeeMult: BigInt(parseInt(process.env.INSTANT_FEE_MULT || '200', 10)),
      instantTipMult: BigInt(parseInt(process.env.INSTANT_TIP_MULT || '250', 10)),
      mirrorTimeoutMs: parseInt(process.env.MIRROR_TIMEOUT_MS || '600000', 10),
      ...opts
    };
    this.stopRequested = false;
    this._monitorHandle = null;
  }

  stop() {
    this.stopRequested = true;
    if (this._monitorHandle) {
      clearInterval(this._monitorHandle);
      this._monitorHandle = null;
    }
  }

  // ---------------------------------------------------------------------
  // Availability
  // ---------------------------------------------------------------------
  async checkMintAvailability(contract) {
    for (const name of AVAILABILITY_CHECKS) {
      try {
        const result = await contract[name]();
        if (result === false) return { available: false, reason: `${name} = false` };
        if (result === true) return { available: true, reason: `${name} = true` };
      } catch (_) { /* function may not exist */ }
    }
    try {
      const paused = await contract.paused();
      if (paused) return { available: false, reason: 'Contract paused' };
    } catch (_) {}
    try {
      const total = await contract.totalSupply();
      const max = await contract.maxSupply();
      if (total >= max) return { available: false, reason: 'Sold out' };
    } catch (_) {}
    return { available: true, reason: 'Unknown (no view) — will attempt' };
  }

  // ---------------------------------------------------------------------
  // Simulation
  // ---------------------------------------------------------------------
  buildCandidates(params, quantity) {
    const proof = params.proof || [];
    const limit = params.limit || 0;
    const timestamp = params.timestamp || 0;
    const signature = params.signature || '0x';
    return [
      { name: 'mint(uint32,uint32,bytes32[],uint256,bytes)', args: [quantity, limit, proof, timestamp, signature] },
      { name: 'mint(uint256,bytes32[])', args: [quantity, proof] },
      { name: 'mint(uint256)', args: [quantity] },
      { name: 'publicMint(uint256)', args: [quantity] },
      { name: 'mint()', args: [] },
      { name: 'claim(uint256,bytes32[])', args: [quantity, proof] },
      { name: 'whitelistMint(uint256,bytes32[])', args: [quantity, proof] },
      { name: 'mintAllowlist(uint256,bytes32[])', args: [quantity, proof] },
      { name: 'safeMint(uint256)', args: [quantity] }
    ];
  }

  async simulateMint(contract, wallet, params, quantity) {
    const value = ethers.parseEther(String((params.price || 0) * quantity));
    const cands = this.buildCandidates(params, quantity);
    for (const c of cands) {
      try {
        await contract[c.name].staticCall(...c.args, { value, from: wallet.address });
        return { ok: true, method: c.name, args: c.args, value };
      } catch (_) { /* try next */ }
    }
    return { ok: false, value };
  }

  // ---------------------------------------------------------------------
  // Monitor loop
  // ---------------------------------------------------------------------
  async waitForMint(contract, params, intervalMs = 2000) {
    emit('👁️ MODO MONITOR: Esperando que el mint se active...', 'info');
    let count = 0;
    return new Promise((resolve, reject) => {
      this._monitorHandle = setInterval(async () => {
        if (this.stopRequested) {
          clearInterval(this._monitorHandle);
          this._monitorHandle = null;
          return reject(new Error('Detenido por usuario'));
        }
        count++;
        try {
          const s = await this.checkMintAvailability(contract);
          broadcast('monitor', { count, ...s });
          if (count % 5 === 0) {
            emit(`⏳ Check #${count}: ${s.available ? '✅' : '❌'} ${s.reason}`, s.available ? 'ok' : 'dim');
          }
          if (s.available) {
            clearInterval(this._monitorHandle);
            this._monitorHandle = null;
            emit('🚀 ¡MINT ACTIVADO! Ejecutando...', 'ok');
            resolve(true);
          }
        } catch (e) {
          emit(`⚠️ Error monitor #${count}: ${e.message}`, 'warn');
        }
      }, intervalMs);
    });
  }

  // ---------------------------------------------------------------------
  // Gas boost
  // ---------------------------------------------------------------------
  async computeGasConfig(mode) {
    const g = { ...this.net.gas };
    try {
      const fee = await this.provider.getFeeData();
      if (fee.maxFeePerGas) {
        const isInstant = mode === 'instant';
        const feeMult = isInstant ? this.opts.instantFeeMult : 120n;
        const tipMult = isInstant ? this.opts.instantTipMult : 150n;
        g.maxFeePerGas = ethers.formatUnits(fee.maxFeePerGas * feeMult / 100n, 'gwei');
        g.maxPriorityFeePerGas = ethers.formatUnits(
          (fee.maxPriorityFeePerGas || fee.maxFeePerGas) * tipMult / 100n, 'gwei'
        );
      }
    } catch (_) { /* fallback to static */ }
    const maxFeePerGas = ethers.parseUnits(String(g.maxFeePerGas), 'gwei');
    let maxPriorityFeePerGas = ethers.parseUnits(String(g.maxPriorityFeePerGas), 'gwei');
    // FIX v3.1: priority no puede superar maxFee (ethers v6 lanza error si sí)
    if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;
    return {
      gasLimit: g.gasLimit,
      maxPriorityFeePerGas,
      maxFeePerGas
    };
  }

  // ---------------------------------------------------------------------
  // Single wallet mint (con retries)
  // ---------------------------------------------------------------------
  async mintSingleWallet({ params, wallet, quantity, walletIndex, mode, maxRetries = 3 }) {
    const contract = new ethers.Contract(params.contract, DEFAULT_MINT_ABI, wallet);
    const txConfigBase = await this.computeGasConfig(mode);

    // Simulación
    let sim = await this.simulateMint(contract, wallet, params, quantity);
    if (!sim.ok) {
      if (mode === 'instant') {
        emit(`   ⚠️ #${walletIndex + 1} simulación falló → INSTANT usa mint(uint256)`, 'warn');
        sim = { ok: true, method: 'mint(uint256)', args: [quantity], value: ethers.parseEther(String((params.price || 0) * quantity)) };
      } else {
        throw new Error('Mint no disponible (todas las simulaciones revirtieron)');
      }
    }

    const txConfig = { ...txConfigBase, value: sim.value };

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        emit(`🚀 Wallet #${walletIndex + 1} intento ${attempt}/${maxRetries} vía ${sim.method}`, 'warn');
        const tx = await contract[sim.method](...sim.args, txConfig);
        emit(`   ✓ TX enviada: ${tx.hash}`, 'ok');
        broadcast('tx-sent', { walletIndex, hash: tx.hash, method: sim.method });

        const receipt = await Promise.race([
          tx.wait(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Timeout wait(30s)')), 30000))
        ]);
        if (receipt.status === 1) {
          emit(`   ✅ Confirmado bloque ${receipt.blockNumber} (${short(wallet.address)})`, 'ok');
          broadcast('tx-confirmed', { walletIndex, hash: tx.hash, block: receipt.blockNumber });
          return { success: true, txHash: tx.hash, block: receipt.blockNumber, method: sim.method };
        }
        throw new Error('TX revertida');
      } catch (e) {
        if (attempt === maxRetries) throw new Error(e.message);
        const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
        await new Promise(r => setTimeout(r, delay));
      }
    }
    throw new Error('Falló después de reintentos');
  }

  // ---------------------------------------------------------------------
  // Parallel batch execution
  // ---------------------------------------------------------------------
  async executeParallelMint({ params, wallets, quantity, mode }) {
    const results = [];
    const errors = [];
    const maxConc = (mode === 'ultra-fast' || mode === 'instant')
      ? this.opts.maxConcurrency
      : 5;
    const concurrency = Math.min(wallets.length, maxConc);

    const batches = [];
    for (let i = 0; i < wallets.length; i += concurrency) {
      batches.push(wallets.slice(i, i + concurrency));
    }

    emit(`⚡ Ejecución paralela: ${wallets.length} wallets en ${batches.length} tanda(s) de hasta ${concurrency}`, 'info');

    for (const batch of batches) {
      if (this.stopRequested) break;
      const promises = batch.map((w, idx) => {
        const globalIndex = wallets.indexOf(w);
        return this.mintSingleWallet({
          params, wallet: w.wallet, quantity,
          walletIndex: globalIndex, mode
        })
          .then(r => { results.push({ address: w.address, ...r }); })
          .catch(e => {
            errors.push({ address: w.address, error: e.message });
            emit(`   ❌ ${short(w.address)}: ${e.message}`, 'err');
          });
      });
      await Promise.all(promises);
      if (batches.length > 1) await new Promise(r => setTimeout(r, 100));
    }

    return { results, errors };
  }

  // ---------------------------------------------------------------------
  // Full run: monitor + balance filter + parallel mint
  // ---------------------------------------------------------------------
  async runWithMonitoring({ params, wallets, quantity, mode }) {
    const startTime = Date.now();
    this.stopRequested = false;

    if (!params?.contract) throw new Error('Falta contract address');
    // FIX v3.1: rechaza contrato cero — antes se colaba y fallaba silencioso
    if (/^0x0{40}$/i.test(params.contract)) {
      emit('❌ Contract address = 0x0000...0000 (inválido). Revisa el scraper/OpenSea o rellena el contrato manualmente.', 'err');
      return { success: false, reason: 'zero contract address' };
    }
    // Verifica que exista bytecode en la dirección (contrato real)
    try {
      const code = await this.provider.getCode(params.contract);
      if (!code || code === '0x') {
        emit(`❌ La dirección ${params.contract} NO tiene código en esta red. ¿Red equivocada?`, 'err');
        return { success: false, reason: 'no code at address' };
      }
    } catch (e) {
      emit(`⚠️ No se pudo verificar bytecode: ${e.message}`, 'warn');
    }

    const contract = new ethers.Contract(params.contract, DEFAULT_MINT_ABI, this.provider);
    const initialCheck = await this.checkMintAvailability(contract);
    broadcast('availability', initialCheck);

    if (!initialCheck.available) {
      if (mode === 'monitor') {
        await this.waitForMint(contract, params, 2000);
      } else if (mode === 'instant') {
        emit(`⚠️ ${initialCheck.reason} → INSTANT ignora y ataca igual`, 'warn');
      } else {
        emit(`❌ Mint no disponible: ${initialCheck.reason}`, 'err');
        emit('💡 Usa modo MONITOR para esperar automáticamente', 'info');
        return { success: false, reason: initialCheck.reason };
      }
    } else {
      emit(`✅ Mint disponible: ${initialCheck.reason}`, 'ok');
    }

    // Filtrar por balance — FIX v3.1: calcular gas REAL en vez de +0.01 fijo
    // (En Robinhood Chain / L2 el gas cuesta centavos, no 0.01 ETH.)
    const gasCfg = await this.computeGasConfig(mode);
    const gasLimit = BigInt(gasCfg.gasLimit || 300000);
    const gasCostWei = gasLimit * gasCfg.maxFeePerGas; // wei
    const priceWei = ethers.parseEther(String((params.price || 0) * quantity));
    const totalNeeded = priceWei + gasCostWei;
    emit(`💵 Necesario por wallet: ${ethers.formatEther(totalNeeded)} (precio ${ethers.formatEther(priceWei)} + gas ${ethers.formatEther(gasCostWei)})`, 'dim');

    const usable = [];
    for (const w of wallets) {
      try {
        const bal = await this.provider.getBalance(w.address);
        if (bal >= totalNeeded) {
          usable.push(w);
        } else {
          emit(`⚠️ ${short(w.address)}: ${ethers.formatEther(bal)} < ${ethers.formatEther(totalNeeded)} requerido`, 'warn');
        }
      } catch (_) {}
    }
    if (usable.length === 0) {
      // En modo INSTANT no filtramos por balance (el usuario asume la responsabilidad)
      if (mode === 'instant') {
        emit('⚠️ INSTANT: ignoro filtro de balance y ataco con todas las wallets', 'warn');
        usable.push(...wallets);
      } else {
        emit('❌ Ninguna wallet tiene fondos suficientes (usa modo INSTANT para forzar)', 'err');
        return { success: false, reason: 'insufficient funds' };
      }
    }
    emit(`💰 ${usable.length}/${wallets.length} wallets listas`, 'info');

    const { results, errors } = await this.executeParallelMint({ params, wallets: usable, quantity, mode });
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    emit(`═════ RESULTADO (${elapsed}s) ═════`, 'info');
    emit(`✅ Exitosos: ${results.length} | ❌ Fallidos: ${errors.length}`, results.length > 0 ? 'ok' : 'err');
    results.forEach(r => emit(`   ✓ ${short(r.address)} → ${r.txHash}`, 'ok'));

    broadcast('run-complete', { success: results.length > 0, results, errors, elapsed });
    return { success: results.length > 0, results, errors, elapsed };
  }

  // ---------------------------------------------------------------------
  // MIRROR MINT: escucha el primer mint (mempool si hay WS, si no Transfer)
  // y replica la calldata con TU wallet (previa simulación).
  // ---------------------------------------------------------------------
  async runMirrorMint({ contractAddress, wallets, quantity = 1 }) {
    if (!contractAddress) throw new Error('Falta contract address para Mirror Mint');
    const wallet = wallets[0]?.wallet;
    if (!wallet) throw new Error('Sin wallets cargadas');
    if (quantity !== 1) {
      emit('⚠️ Mirror Mint replica la tx original — quantity=1 recomendado', 'warn');
    }

    emit(`🧬 MIRROR MINT sobre ${contractAddress}`, 'info');
    emit(this.wsProvider
      ? '   ✓ WebSocket disponible: escucha en MEMPOOL (rápido)'
      : '   ⚠️ Sin WebSocket: solo Transfer confirmado (fallback lento)', 'dim');

    const contract = new ethers.Contract(contractAddress, DEFAULT_MINT_ABI, this.provider);
    const wsContract = this.wsProvider
      ? new ethers.Contract(contractAddress, DEFAULT_MINT_ABI, this.wsProvider)
      : null;

    return new Promise((resolve) => {
      let handled = false;
      const cleanup = () => {
        clearTimeout(timer);
        try { this.wsProvider?.off('pending', pendingHandler); } catch (_) {}
        try { contract.off('Transfer', transferHandler); } catch (_) {}
        try { wsContract?.off('Transfer', transferHandler); } catch (_) {}
      };
      const timer = setTimeout(() => {
        if (handled) return;
        handled = true;
        cleanup();
        emit('⏰ Timeout Mirror Mint', 'err');
        resolve({ success: false, error: 'timeout' });
      }, this.opts.mirrorTimeoutMs);

      const handleCandidate = async (txHash, source) => {
        if (handled || !txHash) return;
        let orig;
        try { orig = await this.provider.getTransaction(txHash); } catch (_) { return; }
        if (!orig || !orig.to) return;
        if (orig.to.toLowerCase() !== contractAddress.toLowerCase()) return;
        if (!orig.data || orig.data === '0x') return;

        handled = true;
        cleanup();

        emit(source === 'mempool'
          ? `🔥 TX detectada en MEMPOOL: ${txHash}`
          : `🔥 TX detectada CONFIRMADA (fallback): ${txHash}`, 'ok');

        try {
          const bump = 12n; // +20%
          const mirrorTx = {
            to: orig.to,
            data: orig.data,
            value: orig.value,
            gasLimit: orig.gasLimit ? (orig.gasLimit * bump / 10n) : 500000n,
            maxFeePerGas: orig.maxFeePerGas ? (orig.maxFeePerGas * bump / 10n) : undefined,
            maxPriorityFeePerGas: orig.maxPriorityFeePerGas ? (orig.maxPriorityFeePerGas * bump / 10n) : undefined
          };

          // Simulación con nuestra wallet
          emit('🧪 Simulando mirror TX con tu wallet...', 'info');
          try {
            await this.provider.call({
              to: mirrorTx.to,
              data: mirrorTx.data,
              value: mirrorTx.value,
              from: wallet.address
            });
            emit('   ✅ Simulación OK', 'ok');
          } catch (simErr) {
            const reason = simErr?.reason || simErr?.shortMessage || simErr?.message || 'revert';
            emit(`   ❌ Simulación revirtió: ${reason}`, 'err');
            emit('   → Proof/whitelist/firma probablemente atada a la wallet original. NO se envió TX (no perdiste gas).', 'warn');
            return resolve({ success: false, error: `sim failed: ${reason}` });
          }

          // Enviar mirror tx en TODAS las wallets en paralelo
          const promises = wallets.map(async (w, i) => {
            try {
              const sent = await w.wallet.sendTransaction(mirrorTx);
              emit(`   ✓ #${i + 1} enviado: ${sent.hash}`, 'ok');
              return { address: w.address, success: true, hash: sent.hash };
            } catch (e) {
              emit(`   ❌ #${i + 1} error: ${e.message}`, 'err');
              return { address: w.address, success: false, error: e.message };
            }
          });
          const results = await Promise.all(promises);
          resolve({ success: results.some(r => r.success), source, results, originalHash: txHash });
        } catch (err) {
          emit(`❌ Mirror Mint falló: ${err.message}`, 'err');
          resolve({ success: false, error: err.message });
        }
      };

      const pendingHandler = (txHash) => handleCandidate(txHash, 'mempool');
      if (this.wsProvider) {
        try { this.wsProvider.on('pending', pendingHandler); } catch (_) {}
      }

      const transferHandler = (from, to, tokenId, event) => {
        if (String(from).toLowerCase() !== ethers.ZeroAddress.toLowerCase()) return;
        handleCandidate(event?.log?.transactionHash || event?.transactionHash, 'confirmed');
      };
      (wsContract || contract).on('Transfer', transferHandler);
    });
  }
}

module.exports = { MintEngine, DEFAULT_MINT_ABI };
