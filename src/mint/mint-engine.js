/**
 * MintEngine — v3.2
 * -----------------
 * Novedades v3.2 sobre v3.1:
 *   • checkWalletWhitelist(): pre-check on-chain (isWhitelisted / verifyProof /
 *     mapping whitelist / getWhitelistLimit) para filtrar wallets sin WL.
 *   • Concurrencia dinámica adaptativa (min→max) según latencia observada.
 *   • Pre-calentamiento paralelo: nonces + balances de todas las wallets.
 *   • Gas pricing adaptativo con modos RACE (130% del pico del mempool)
 *     y SAFE (110% del base fee).
 *   • Cola de prioridad por saldo (wallets con más balance primero).
 *   • Retry individual en "replacement fee too low" con gas bumpeado.
 *   • Manejo de errores por wallet — un fallo NO detiene al resto.
 *   • Log detallado por wallet.
 *
 * Todo lo de v3.1 (simulación, monitor loop, mirror mint, availability,
 * boost de gas para modo instant) sigue funcionando.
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
  // Whitelist checks (view)
  'function isWhitelisted(address) view returns (bool)',
  'function whitelisted(address) view returns (bool)',
  'function whitelist(address) view returns (bool)',
  'function whitelist(address) view returns (uint256)',
  'function getWhitelistLimit(address) view returns (uint256)',
  'function verifyProof(address, bytes32[]) view returns (bool)',
  'function verifyProof(bytes32[], address) view returns (bool)',
  'function canMint(address) view returns (bool)',
  'function eligibleFor(address) view returns (bool)',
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

// Errores que se benefician de retry con gas bumpeado
const REPLACEMENT_ERRORS = [
  'replacement fee too low',
  'replacement transaction underpriced',
  'transaction underpriced',
  'nonce too low',
  'already known'
];

function isReplacementError(msg) {
  const m = String(msg || '').toLowerCase();
  return REPLACEMENT_ERRORS.some(e => m.includes(e));
}

class MintEngine {
  constructor({ networkConfig, provider, wsProvider = null, opts = {}, config = {}, backendFetcher = null }) {
    this.net = networkConfig;
    this.provider = provider;
    this.wsProvider = wsProvider;
    this.backendFetcher = backendFetcher;
    // Configuración cargada desde config/mint-config.json (secciones parallel, gas, whitelist)
    this.config = {
      parallel: {
        max_concurrent: 50,
        min_concurrent: 20,
        batch_size: 10,
        delay_between_batches_ms: 100,
        adaptive_scaling: true,
        prewarm_nonces: true,
        prewarm_balances: true,
        priority_by_balance: true
      },
      gas: {
        mode: 'RACE',
        race_multiplier_pct: 130,
        safe_multiplier_pct: 110,
        replacement_bump_pct: 130,
        individual_retry_on_replacement: true,
        individual_retry_max_attempts: 2
      },
      whitelist: {
        check_onchain: true,
        skip_if_no_wl: true
      },
      ...config
    };
    this.opts = {
      maxConcurrency: parseInt(process.env.MAX_CONCURRENCY || String(this.config.parallel.max_concurrent), 10),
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
  // Whitelist pre-check on-chain (v3.2)
  // ---------------------------------------------------------------------
  /**
   * Verifica que `walletAddress` está en la whitelist del contrato.
   * Prueba varias formas conocidas: isWhitelisted / whitelisted / whitelist(mapping) /
   * verifyProof / canMint / eligibleFor.
   *
   * Devuelve { hasWL: bool, method: string, reason: string }.
   * Si el contrato no expone NINGÚN check on-chain conocido, devuelve
   * { hasWL: true, method: 'no-check', reason: 'contract has no wl view' }
   * — es decir, NO bloqueamos por precaución (dejamos que la simulación decida).
   */
  async checkWalletWhitelist(walletAddress, contract, params = {}) {
    if (!walletAddress) return { hasWL: false, method: 'none', reason: 'no address' };
    const proof = Array.isArray(params.proof) ? params.proof : [];

    // 1) isWhitelisted(address)
    try {
      const r = await contract.isWhitelisted(walletAddress);
      return { hasWL: !!r, method: 'isWhitelisted', reason: `= ${r}` };
    } catch (_) {}

    // 2) whitelisted(address)
    try {
      const r = await contract.whitelisted(walletAddress);
      return { hasWL: !!r, method: 'whitelisted', reason: `= ${r}` };
    } catch (_) {}

    // 3) canMint(address)
    try {
      const r = await contract.canMint(walletAddress);
      return { hasWL: !!r, method: 'canMint', reason: `= ${r}` };
    } catch (_) {}

    // 4) eligibleFor(address)
    try {
      const r = await contract.eligibleFor(walletAddress);
      return { hasWL: !!r, method: 'eligibleFor', reason: `= ${r}` };
    } catch (_) {}

    // 5) whitelist(address) — mapping público → bool | uint
    try {
      const r = await contract.whitelist(walletAddress);
      if (typeof r === 'boolean') return { hasWL: r, method: 'whitelist(bool)', reason: `= ${r}` };
      // uint: >0 = permitido
      const n = typeof r === 'bigint' ? r : BigInt(r);
      return { hasWL: n > 0n, method: 'whitelist(uint)', reason: `= ${n.toString()}` };
    } catch (_) {}

    // 6) getWhitelistLimit(address) — devuelve uint del límite; 0 = sin wl
    try {
      const r = await contract.getWhitelistLimit(walletAddress);
      const n = typeof r === 'bigint' ? r : BigInt(r);
      return { hasWL: n > 0n, method: 'getWhitelistLimit', reason: `limit = ${n.toString()}` };
    } catch (_) {}

    // 7) verifyProof(address, proof) — necesita la proof del backend
    if (proof.length > 0) {
      try {
        const r = await contract.verifyProof(walletAddress, proof);
        return { hasWL: !!r, method: 'verifyProof(addr,proof)', reason: `= ${r}` };
      } catch (_) {}
      try {
        const r = await contract.verifyProof(proof, walletAddress);
        return { hasWL: !!r, method: 'verifyProof(proof,addr)', reason: `= ${r}` };
      } catch (_) {}
    }

    return {
      hasWL: true,
      method: 'no-check',
      reason: 'contrato sin vista WL conocida — no se puede pre-check'
    };
  }

  /**
   * Filtra la lista de wallets dejando solo las que pasan el WL check.
   * Si params.perWalletData existe (rellenado por BackendFetcher),
   * usa la proof específica de esa wallet.
   */
  async filterWhitelistedWallets(wallets, contract, params) {
    if (!this.config.whitelist.check_onchain) {
      return { usable: wallets.slice(), skipped: [] };
    }
    emit(`🔐 Verificando WL on-chain para ${wallets.length} wallet(s)...`, 'info');

    const perWallet = params.perWalletData || {};
    const checks = await Promise.all(wallets.map(async (w) => {
      const walletParams = {
        ...params,
        proof: perWallet[w.address.toLowerCase()]?.proof || params.proof || []
      };
      try {
        const r = await this.checkWalletWhitelist(w.address, contract, walletParams);
        return { w, r };
      } catch (e) {
        return { w, r: { hasWL: true, method: 'error', reason: e.message } };
      }
    }));

    const usable = [];
    const skipped = [];
    for (const { w, r } of checks) {
      if (r.hasWL) {
        usable.push(w);
        emit(`   ✅ ${short(w.address)} WL vía ${r.method} (${r.reason})`, 'ok');
      } else {
        skipped.push({ address: w.address, reason: `${r.method}: ${r.reason}` });
        emit(`   ❌ ${short(w.address)} SIN WL (${r.method}: ${r.reason})`, 'warn');
      }
    }
    emit(`🔐 WL check: ${usable.length}/${wallets.length} pasaron`, 'info');
    return { usable, skipped };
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
  // Gas pricing v3.2 — RACE / SAFE / instant
  // ---------------------------------------------------------------------
  /**
   * mode: 'instant' → 2x-2.5x (comportamiento v3.1)
   *       'race'    → 130% del maxFeePerGas del mempool (RECOMMENDED para batalla)
   *       'safe'    → 110% del baseFee (conservador, para redes tranquilas)
   *       'monitor' | 'ultra-fast' | 'informative' → mismo que v3.1
   */
  async computeGasConfig(mode) {
    const g = { ...this.net.gas };
    const gasMode = this.config.gas.mode; // RACE | SAFE (default para modos "normales")
    const raceMult = BigInt(this.config.gas.race_multiplier_pct || 130);
    const safeMult = BigInt(this.config.gas.safe_multiplier_pct || 110);

    try {
      const fee = await this.provider.getFeeData();
      if (fee.maxFeePerGas) {
        let feeMult, tipMult;
        if (mode === 'instant') {
          feeMult = this.opts.instantFeeMult;
          tipMult = this.opts.instantTipMult;
        } else if (mode === 'race' || (mode !== 'safe' && gasMode === 'RACE')) {
          feeMult = raceMult;
          tipMult = raceMult;
        } else if (mode === 'safe' || gasMode === 'SAFE') {
          feeMult = safeMult;
          tipMult = safeMult;
        } else {
          feeMult = 120n;
          tipMult = 150n;
        }
        g.maxFeePerGas = ethers.formatUnits(fee.maxFeePerGas * feeMult / 100n, 'gwei');
        g.maxPriorityFeePerGas = ethers.formatUnits(
          (fee.maxPriorityFeePerGas || fee.maxFeePerGas) * tipMult / 100n, 'gwei'
        );
      }
    } catch (_) { /* fallback to static */ }
    const maxFeePerGas = ethers.parseUnits(String(g.maxFeePerGas), 'gwei');
    let maxPriorityFeePerGas = ethers.parseUnits(String(g.maxPriorityFeePerGas), 'gwei');
    if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;
    return {
      gasLimit: g.gasLimit,
      maxPriorityFeePerGas,
      maxFeePerGas
    };
  }

  /**
   * Bump manual (para retry por replacement-fee).
   * Multiplica maxFeePerGas y maxPriorityFeePerGas por replacement_bump_pct.
   */
  bumpGasConfig(gasCfg) {
    const mult = BigInt(this.config.gas.replacement_bump_pct || 130);
    return {
      gasLimit: gasCfg.gasLimit,
      maxFeePerGas: gasCfg.maxFeePerGas * mult / 100n,
      maxPriorityFeePerGas: gasCfg.maxPriorityFeePerGas * mult / 100n
    };
  }

  // ---------------------------------------------------------------------
  // Pre-warm: nonces y balances en paralelo (v3.2)
  // ---------------------------------------------------------------------
  async prewarmWallets(wallets) {
    const needNonces = this.config.parallel.prewarm_nonces;
    const needBalances = this.config.parallel.prewarm_balances;
    if (!needNonces && !needBalances) return { nonces: {}, balances: {} };

    emit(`🔥 Pre-calentando ${wallets.length} wallet(s)${needNonces ? ' [nonces]' : ''}${needBalances ? ' [balances]' : ''}...`, 'info');
    const nonces = {};
    const balances = {};

    const jobs = wallets.map(async (w) => {
      const p = [];
      if (needNonces) {
        p.push(this.provider.getTransactionCount(w.address, 'pending')
          .then(n => { nonces[w.address.toLowerCase()] = n; })
          .catch(() => {}));
      }
      if (needBalances) {
        p.push(this.provider.getBalance(w.address)
          .then(b => { balances[w.address.toLowerCase()] = b; })
          .catch(() => { balances[w.address.toLowerCase()] = 0n; }));
      }
      await Promise.all(p);
    });
    await Promise.all(jobs);

    emit(`   ✓ Pre-calentamiento OK`, 'dim');
    return { nonces, balances };
  }

  // ---------------------------------------------------------------------
  // Single wallet mint (con retries + retry por replacement-fee)
  // ---------------------------------------------------------------------
  async mintSingleWallet({ params, wallet, quantity, walletIndex, mode, maxRetries = 3, nonce = undefined }) {
    const contract = new ethers.Contract(params.contract, DEFAULT_MINT_ABI, wallet);
    let txConfigBase = await this.computeGasConfig(mode);

    // Params específicos por wallet (backend fetcher)
    const perWallet = (params.perWalletData || {})[wallet.address.toLowerCase()] || {};
    const walletParams = {
      ...params,
      proof: perWallet.proof || params.proof,
      signature: perWallet.signature || params.signature,
      timestamp: perWallet.timestamp || params.timestamp,
      limit: perWallet.limit || params.limit,
      salt: perWallet.salt || params.salt
    };

    // Simulación
    let sim = await this.simulateMint(contract, wallet, walletParams, quantity);
    if (!sim.ok) {
      if (mode === 'instant') {
        emit(`   ⚠️ #${walletIndex + 1} simulación falló → INSTANT usa mint(uint256)`, 'warn');
        sim = { ok: true, method: 'mint(uint256)', args: [quantity], value: ethers.parseEther(String((walletParams.price || 0) * quantity)) };
      } else {
        throw new Error('sim-failed: Mint no disponible (todas las simulaciones revirtieron)');
      }
    }

    let currentGas = { ...txConfigBase };
    const replacementMax = this.config.gas.individual_retry_max_attempts || 2;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const txConfig = {
        ...currentGas,
        value: sim.value,
        ...(nonce !== undefined ? { nonce } : {})
      };
      try {
        emit(`🚀 Wallet #${walletIndex + 1} (${short(wallet.address)}) intento ${attempt}/${maxRetries} vía ${sim.method}`, 'warn');
        const tx = await contract[sim.method](...sim.args, txConfig);
        emit(`   ✓ TX enviada: ${tx.hash}`, 'ok');
        broadcast('tx-sent', { walletIndex, address: wallet.address, hash: tx.hash, method: sim.method });

        const receipt = await Promise.race([
          tx.wait(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Timeout wait(30s)')), 30000))
        ]);
        if (receipt.status === 1) {
          emit(`   ✅ Confirmado bloque ${receipt.blockNumber} (${short(wallet.address)})`, 'ok');
          broadcast('tx-confirmed', { walletIndex, address: wallet.address, hash: tx.hash, block: receipt.blockNumber });
          return { success: true, txHash: tx.hash, block: receipt.blockNumber, method: sim.method };
        }
        throw new Error('TX revertida');
      } catch (e) {
        const msg = e?.shortMessage || e?.reason || e?.message || String(e);
        // Retry con gas bumpeado si es replacement fee too low
        if (isReplacementError(msg) && this.config.gas.individual_retry_on_replacement && attempt < maxRetries) {
          currentGas = this.bumpGasConfig(currentGas);
          emit(`   ↻ ${short(wallet.address)} replacement-fee → bump ${this.config.gas.replacement_bump_pct}% y reintento`, 'warn');
          continue;
        }
        if (attempt === maxRetries) {
          throw new Error(this._classifyError(msg));
        }
        const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
        await new Promise(r => setTimeout(r, delay));
      }
    }
    throw new Error('Falló después de reintentos');
  }

  _classifyError(msg) {
    const m = String(msg || '').toLowerCase();
    if (m.includes('insufficient funds')) return `NO_GAS: ${msg}`;
    if (m.includes('nonce')) return `NONCE_ERR: ${msg}`;
    if (isReplacementError(msg)) return `REPLACEMENT_FEE: ${msg}`;
    if (m.includes('not whitelisted') || m.includes('not eligible') || m.includes('invalid proof')) return `NO_WL: ${msg}`;
    if (m.includes('user rejected')) return `USER_REJECTED: ${msg}`;
    if (m.includes('sim-failed')) return msg;
    return msg;
  }

  // ---------------------------------------------------------------------
  // Cola de prioridad por saldo (v3.2)
  // ---------------------------------------------------------------------
  _sortByBalanceDesc(wallets, balances) {
    if (!this.config.parallel.priority_by_balance) return wallets.slice();
    return wallets.slice().sort((a, b) => {
      const ba = balances[a.address.toLowerCase()] || 0n;
      const bb = balances[b.address.toLowerCase()] || 0n;
      if (ba === bb) return 0;
      return ba > bb ? -1 : 1;
    });
  }

  // ---------------------------------------------------------------------
  // Parallel batch execution (v3.2: adaptativo + prioridad + nonces)
  // ---------------------------------------------------------------------
  async executeParallelMint({ params, wallets, quantity, mode, nonces = {} }) {
    const results = [];
    const errors = [];

    // Concurrencia dinámica
    const minC = this.config.parallel.min_concurrent || 20;
    const maxC = this.opts.maxConcurrency || this.config.parallel.max_concurrent || 50;
    const adaptive = this.config.parallel.adaptive_scaling;
    let concurrency = Math.min(wallets.length, adaptive ? minC : maxC);
    if (mode !== 'ultra-fast' && mode !== 'instant' && mode !== 'race' && !adaptive) {
      concurrency = Math.min(wallets.length, 5); // legacy conservador
    }

    emit(`⚡ Ejecución paralela: ${wallets.length} wallets · concurrencia inicial=${concurrency} (min=${minC} max=${maxC}${adaptive ? ' adaptativa' : ''})`, 'info');

    let cursor = 0;
    let batchNum = 0;
    while (cursor < wallets.length) {
      if (this.stopRequested) break;
      batchNum++;
      const slice = wallets.slice(cursor, cursor + concurrency);
      cursor += slice.length;
      const t0 = Date.now();

      const settled = await Promise.allSettled(slice.map((w) => {
        const globalIndex = wallets.indexOf(w);
        const nonce = nonces[w.address.toLowerCase()];
        return this.mintSingleWallet({
          params, wallet: w.wallet, quantity,
          walletIndex: globalIndex, mode,
          nonce
        }).then(r => ({ address: w.address, ...r }));
      }));

      for (let i = 0; i < settled.length; i++) {
        const s = settled[i];
        const w = slice[i];
        if (s.status === 'fulfilled') {
          results.push(s.value);
        } else {
          const msg = s.reason?.message || String(s.reason);
          errors.push({ address: w.address, error: msg });
          emit(`   ❌ ${short(w.address)}: ${msg}`, 'err');
          broadcast('wallet-error', { address: w.address, error: msg });
        }
      }

      // Ajuste adaptativo: si la tanda fue rápida y sin fallos de red/gas, escalar
      if (adaptive && concurrency < maxC) {
        const elapsed = Date.now() - t0;
        const failRate = settled.filter(s => s.status === 'rejected').length / settled.length;
        if (elapsed < 8000 && failRate < 0.3) {
          const next = Math.min(maxC, Math.ceil(concurrency * 1.5));
          if (next > concurrency) {
            emit(`   📈 Escalando concurrencia ${concurrency} → ${next} (batch en ${elapsed}ms, fail=${(failRate * 100).toFixed(0)}%)`, 'dim');
            concurrency = next;
          }
        } else if (failRate > 0.5 && concurrency > minC) {
          const next = Math.max(minC, Math.floor(concurrency / 2));
          emit(`   📉 Bajando concurrencia ${concurrency} → ${next} (fail=${(failRate * 100).toFixed(0)}%)`, 'warn');
          concurrency = next;
        }
      }

      if (cursor < wallets.length) {
        await new Promise(r => setTimeout(r, this.config.parallel.delay_between_batches_ms || 100));
      }
    }

    return { results, errors };
  }

  // ---------------------------------------------------------------------
  // Full run: monitor + WL check + balance filter + prewarm + parallel mint
  // ---------------------------------------------------------------------
  async runWithMonitoring({ params, wallets, quantity, mode }) {
    const startTime = Date.now();
    this.stopRequested = false;

    if (!params?.contract) throw new Error('Falta contract address');
    if (/^0x0{40}$/i.test(params.contract)) {
      emit('❌ Contract address = 0x0000...0000 (inválido). Revisa el scraper/OpenSea o rellena el contrato manualmente.', 'err');
      return { success: false, reason: 'zero contract address' };
    }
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

    // ------------------------------------------------------------
    // v3.2: BACKEND FETCHER — obtener datos por wallet (opcional)
    // ------------------------------------------------------------
    if (this.backendFetcher && params.mintPageUrl) {
      try {
        emit(`🔎 BackendFetcher activo — detectando endpoint...`, 'info');
        const endpoint = await this.backendFetcher.detectEndpoint(params.mintPageUrl);
        const perWalletData = {};
        const jobs = wallets.map(async (w, idx) => {
          try {
            const d = await this.backendFetcher.fetchForWallet(w.address, endpoint, { walletIndex: idx });
            perWalletData[w.address.toLowerCase()] = d;
          } catch (e) {
            emit(`   ⚠️ backend fail para ${short(w.address)}: ${e.message}`, 'warn');
          }
        });
        await Promise.all(jobs);
        params.perWalletData = perWalletData;
        const got = Object.keys(perWalletData).length;
        emit(`   📥 Datos backend obtenidos para ${got}/${wallets.length} wallets`, got > 0 ? 'ok' : 'warn');
      } catch (e) {
        emit(`⚠️ BackendFetcher falló: ${e.message} — se sigue con params manuales/scraper`, 'warn');
      }
    }

    // ------------------------------------------------------------
    // v3.2: WHITELIST PRE-CHECK on-chain
    // ------------------------------------------------------------
    let wlUsable = wallets;
    if (this.config.whitelist.check_onchain && mode !== 'instant') {
      const { usable, skipped } = await this.filterWhitelistedWallets(wallets, contract, params);
      broadcast('wl-check', { total: wallets.length, usable: usable.length, skipped: skipped.length, skipList: skipped });
      if (this.config.whitelist.skip_if_no_wl) {
        wlUsable = usable;
      }
      if (wlUsable.length === 0) {
        emit('❌ Ninguna wallet pasó el WL check (usa modo INSTANT para forzar o desactiva check_onchain)', 'err');
        return { success: false, reason: 'no wallet with WL', skipped };
      }
    }

    // ------------------------------------------------------------
    // Balance filter (con gas real, como v3.1)
    // ------------------------------------------------------------
    const gasCfg = await this.computeGasConfig(mode);
    const gasLimit = BigInt(gasCfg.gasLimit || 300000);
    const gasCostWei = gasLimit * gasCfg.maxFeePerGas;
    const priceWei = ethers.parseEther(String((params.price || 0) * quantity));
    const totalNeeded = priceWei + gasCostWei;
    emit(`💵 Necesario por wallet: ${ethers.formatEther(totalNeeded)} (precio ${ethers.formatEther(priceWei)} + gas ${ethers.formatEther(gasCostWei)})`, 'dim');

    // ------------------------------------------------------------
    // v3.2: PRE-WARM (nonces + balances en paralelo)
    // ------------------------------------------------------------
    const { nonces, balances } = await this.prewarmWallets(wlUsable);

    const usable = [];
    for (const w of wlUsable) {
      const bal = balances[w.address.toLowerCase()];
      if (bal === undefined) {
        try {
          const b = await this.provider.getBalance(w.address);
          if (b >= totalNeeded) usable.push(w);
          else emit(`⚠️ ${short(w.address)}: ${ethers.formatEther(b)} < ${ethers.formatEther(totalNeeded)} requerido`, 'warn');
        } catch (_) {}
      } else if (bal >= totalNeeded) {
        usable.push(w);
      } else {
        emit(`⚠️ ${short(w.address)}: ${ethers.formatEther(bal)} < ${ethers.formatEther(totalNeeded)} requerido`, 'warn');
      }
    }

    if (usable.length === 0) {
      if (mode === 'instant') {
        emit('⚠️ INSTANT: ignoro filtro de balance y ataco con todas las wallets', 'warn');
        usable.push(...wlUsable);
      } else {
        emit('❌ Ninguna wallet tiene fondos suficientes (usa modo INSTANT para forzar)', 'err');
        return { success: false, reason: 'insufficient funds' };
      }
    }

    // ------------------------------------------------------------
    // v3.2: PRIORIDAD POR SALDO
    // ------------------------------------------------------------
    const ordered = this._sortByBalanceDesc(usable, balances);
    emit(`💰 ${ordered.length}/${wallets.length} wallets listas (orden: mayor saldo primero)`, 'info');

    const { results, errors } = await this.executeParallelMint({
      params, wallets: ordered, quantity, mode, nonces
    });
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    emit(`═════ RESULTADO (${elapsed}s) ═════`, 'info');
    emit(`✅ Exitosos: ${results.length} | ❌ Fallidos: ${errors.length}`, results.length > 0 ? 'ok' : 'err');
    results.forEach(r => emit(`   ✓ ${short(r.address)} → ${r.txHash}`, 'ok'));
    if (errors.length > 0) {
      emit('— Detalle de fallos —', 'dim');
      errors.forEach(e => emit(`   ✗ ${short(e.address)}: ${e.error}`, 'dim'));
    }

    broadcast('run-complete', { success: results.length > 0, results, errors, elapsed });
    return { success: results.length > 0, results, errors, elapsed };
  }

  // ---------------------------------------------------------------------
  // MIRROR MINT (sin cambios sustanciales — solo mantiene compatibilidad)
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
          const bump = 12n;
          const mirrorTx = {
            to: orig.to,
            data: orig.data,
            value: orig.value,
            gasLimit: orig.gasLimit ? (orig.gasLimit * bump / 10n) : 500000n,
            maxFeePerGas: orig.maxFeePerGas ? (orig.maxFeePerGas * bump / 10n) : undefined,
            maxPriorityFeePerGas: orig.maxPriorityFeePerGas ? (orig.maxPriorityFeePerGas * bump / 10n) : undefined
          };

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
