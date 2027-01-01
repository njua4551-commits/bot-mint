'use strict';

const { ethers } = require('ethers');
const { emit, short, broadcast } = require('../util/logger');
const { OperationLock } = require('./operation-lock');
const { Pending, resolveKnownTransaction } = require('./pending');
const preparedCalls = Symbol('preparedCalls');
const drop = require('./drop-preview');
const seaDrop = require('./seadrop-preview');
const { validateQuantity, priceLimit, verifyTestContract } = require('./validation');

const SALE = ['saleActive', 'mintActive', 'isMintActive', 'hasStarted', 'saleIsActive',
  'publicSaleActive', 'presaleActive'];
const WL = ['isWhitelisted', 'whitelisted', 'canMint', 'eligibleFor'];
const DEFAULT_MINT_ABI = [
  ...drop.abi,
  'function supportsInterface(bytes4) view returns (bool)',
  ...['mint(uint32,uint32,bytes32[],uint256,bytes)', 'mint(uint256,bytes32[])',
    'mint(uint256)', 'publicMint(uint256)', 'mint()', 'claim(uint256,bytes32[])',
    'safeMint(uint256)', 'whitelistMint(uint256,bytes32[])', 'mintAllowlist(uint256,bytes32[])']
    .map(sig => `function ${sig} payable`),
  ...WL.map(name => `function ${name}(address) view returns (bool)`),
  'function canMint(address,uint256) view returns (bool)',
  'function merkleRoot() view returns (bytes32)',
  'function getMintStats(address) view returns (uint256,uint256,uint256)',
  'function getActiveClaimConditionId() view returns (uint256)',
  'function whitelist(address) view returns (uint256)',
  'function getWhitelistLimit(address) view returns (uint256)',
  'function verifyProof(address,bytes32[]) view returns (bool)',
  'function verifyProof(bytes32[],address) view returns (bool)',
  ...[...SALE, 'paused'].map(name => `function ${name}() view returns (bool)`),
  ...['totalSupply', 'totalMinted', 'maxSupply', 'mintPrice', 'maxPerWallet']
    .map(name => `function ${name}() view returns (uint256)`),
  'function mintedBy(address) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)'
];

function chainIdNumber(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && ['number', 'bigint', 'string'].includes(typeof value) ? n : null;
}

// Missing selectors are normal for third-party collections. Transport failures are not.
async function optional(contract, method, ...args) {
  if (typeof contract[method] !== 'function') return undefined;
  try { return await contract[method](...args); } catch (err) {
    if (err.code === 'BAD_DATA' && err.value === '0x') return undefined;
    if (err.code === 'CALL_EXCEPTION' && err.data === '0x') return undefined;
    throw err;
  }
}

function hasCredentials(params) {
  return !!(params.proof?.length || (params.signature && params.signature !== '0x'));
}

function forWallet(params, address) {
  if (!params.perWalletData) return params;
  const data = params.perWalletData[address.toLowerCase()];
  return { ...params, proof: data?.proof, signature: data?.signature,
    timestamp: data?.timestamp, limit: data?.limit, merkleRoot: data?.merkleRoot ?? params.merkleRoot,
    accessFailed: data?.accessFailed,
    missingAccess: !data || (!data.proof?.length && (!data.signature || data.signature === '0x')) };
}

class MintEngine {
  constructor({ networkConfig, provider, wsProvider = null, opts = {}, config = {}, backendFetcher = null }) {
    this.net = networkConfig;
    this.provider = provider;
    this.wsProvider = wsProvider;
    this.backendFetcher = backendFetcher;
    this.config = {
      ...config,
      parallel: { max_concurrent: 50, min_concurrent: 20, priority_by_balance: true,
        adaptive_scaling: true, delay_between_batches_ms: 100, ...config.parallel },
      gas: { mode: 'RACE', race_multiplier_pct: 130, safe_multiplier_pct: 110, ...config.gas }
    };
    this.opts = { maxConcurrency: Number(process.env.MAX_CONCURRENCY || this.config.parallel.max_concurrent),
      mirrorTimeoutMs: Number(process.env.MIRROR_TIMEOUT_MS || 600000), intervalMs: 2000,
      watchIntervalMs: 5000, watchChecks: 360, ...opts };
    this.operationLock = new OperationLock();
    this.pending = new Pending(opts.pendingDir);
    this.cancel = new AbortController();
  }

  get stopRequested() { return this.cancel.signal.aborted; }
  stop() { this.cancel.abort(new Error('Detenido por usuario')); }
  resetStop() {
    if (this.stopRequested) this.cancel = new AbortController();
  }

  async verifyProviderNetwork() {
    const expected = this.net?.chainId;
    if (!Number.isSafeInteger(expected) || expected < 1) throw new Error('Red desconocida o chainId inválido');
    const live = await this.provider.getNetwork();
    const actual = chainIdNumber(live?.chainId);
    if (actual !== expected) throw new Error(`Discordancia de red: configurada=${expected}, proveedor=${actual}`);
    return actual;
  }

  async validateContractAddress(address, testOnly = false, operation) {
    if (!ethers.isAddress(address) || ethers.getAddress(address) === ethers.ZeroAddress) {
      throw new Error('Contrato inválido');
    }
    const normalized = ethers.getAddress(address);
    const code = await this.provider.getCode(normalized);
    if (!ethers.isHexString(code, true) || code === '0x') throw new Error('Contrato inválido: no hay bytecode');
    if (testOnly) verifyTestContract(this.net.chainId, code);
    if (operation) {
      const hash = ethers.keccak256(code);
      if (operation.codeHash && operation.codeHash !== hash) throw new Error('El código del contrato cambió; operación bloqueada');
      operation.codeHash = hash;
    }
    return normalized;
  }

  resolveKnownTransaction(hash) {
    return resolveKnownTransaction(this.provider, hash);
  }

  async verifyCollection(contract) {
    if (this.net.chainId === 10143) return; // validated against the exact runtime profile
    if (await optional(contract, 'supportsInterface', '0x80ac58cd') !== true ||
        await optional(contract, 'supportsInterface', '0xffffffff') !== false) {
      throw new Error('No se pudo verificar la interfaz ERC-721 en esta red');
    }
  }

  async checkMintAvailability(contract, quantity = 1, strict = false) {
    let sale;
    for (const name of strict ? ['saleActive'] : SALE) {
      sale = await optional(contract, name);
      if (typeof sale === 'boolean') break;
    }
    if (typeof sale !== 'boolean') throw new Error('No se pudo verificar la apertura');
    const paused = await optional(contract, 'paused');
    const max = await optional(contract, 'maxSupply');
    const total = await optional(contract, 'totalMinted') ?? (strict ? undefined : await optional(contract, 'totalSupply'));
    if (strict && (typeof paused !== 'boolean' || max == null || total == null)) {
      throw new Error('No se pudo verificar pausa o suministro');
    }
    if (max != null && total != null && total + BigInt(quantity) > max) {
      return { available: false, reason: 'Suministro insuficiente' };
    }
    if (paused || !sale) return { available: false, wait: true, reason: paused ? 'En pausa' : 'Venta cerrada' };
    return { available: true, reason: 'Venta abierta', remaining: max != null && total != null ? String(max - total) : null };
  }

  async waitForMint(contract, params, intervalMs = this.opts.intervalMs, quantity = 1) {
    const { setTimeout: delay } = require('node:timers/promises');
    const { signal } = this.cancel;
    let failures = 0;
    for (let count = 1; ; count++) {
      if (params.preview && count > this.opts.watchChecks) throw new Error('Tiempo de espera agotado');
      try { await delay(intervalMs * 2 ** failures, null, { signal }); } catch { throw signal.reason; }
      let status;
      try {
        await this.verifyProviderNetwork();
        status = await this.checkMintAvailability(contract, quantity, params.testOnly);
        failures = 0;
      } catch (err) {
        if (!['TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(err.code) || ++failures > 3) throw err;
        emit(`Lectura RPC interrumpida; reintento ${failures}/3`, 'warn');
        continue;
      }
      broadcast('monitor', { count, ...status });
      if (!status.wait) return status;
    }
  }

  async checkWalletWhitelist(address, contract, params = {}) {
    const deny = (code, reason) => ({ hasWL: false, code, method: 'no-check', reason });
    const quantity = validateQuantity(params.quantity ?? 1);
    const checks = [];
    if (params.testOnly) checks.push(['isWhitelisted', address]);
    if (!params.testOnly) {
      if (params.accessFailed) return deny('UNVERIFIED', 'No se pudo consultar el acceso de esta wallet');
      if (params.proof != null && (!Array.isArray(params.proof) || params.proof.length > 64 ||
          !params.proof.every(item => typeof item === 'string' && ethers.isHexString(item, 32)))) {
        return deny('INVALID_PROOF', 'Prueba Merkle con formato inválido');
      }
      if (params.missingAccess || (params.merkleRoot && params.merkleRoot !== ethers.ZeroHash && !params.proof?.length)) {
        return deny('MISSING_ACCESS', 'Falta la prueba o firma oficial de esta wallet');
      }
      if (params.proof?.length) {
        checks.push(['verifyProof(address,bytes32[])', address, params.proof],
        ['verifyProof(bytes32[],address)', params.proof, address]);
      } else {
        checks.push(['isWhitelisted', address], ['whitelisted', address],
          ['canMint(address,uint256)', address, quantity], ['canMint(address)', address],
          ['eligibleFor', address], ['whitelist', address], ['getWhitelistLimit', address]);
      }
    }
    for (const [method, ...args] of checks) {
      const result = await optional(contract, method, ...args);
      if (result === undefined) continue;
      if (typeof result !== 'boolean' && typeof result !== 'bigint') return deny('UNVERIFIED', 'Respuesta de acceso inválida');
      const hasWL = result === true || (typeof result === 'bigint' && result > 0n);
      if (method === 'getWhitelistLimit' && hasWL && result < BigInt(quantity)) {
        return deny('QUOTA', 'Cupo de la lista insuficiente');
      }
      return { hasWL, method, code: hasWL ? 'ALLOWED' : 'DENIED',
        reason: hasWL ? 'Acceso verificado; falta simular' : method.startsWith('verifyProof')
          ? 'Prueba rechazada para esta wallet' : method.startsWith('canMint') ? 'Mint no permitido ahora' : 'Fuera de la lista' };
    }
    if (!params.testOnly && !params.proof?.length && !params.signature) {
      const root = await optional(contract, 'merkleRoot');
      if (root && root !== ethers.ZeroHash) return deny('MISSING_ACCESS', 'Falta la prueba Merkle oficial de esta wallet');
    }
    return deny('UNVERIFIED', 'Autorización sin verificar; se requiere un método compatible con la colección');
  }

  async checkEligibility(contract, address, params, quantity) {
    if (params.accessFailed || params.missingAccess) {
      const error = params.accessFailed ? 'No se pudo consultar el acceso de esta wallet' : 'Falta el permiso individual';
      throw Object.assign(new Error(error), { accessCode: params.accessFailed ? 'UNVERIFIED' : 'MISSING_ACCESS' });
    }
    if (params[drop.phaseKey]?.seaDrop) return seaDrop.verify(contract, address, quantity, params[drop.phaseKey]);
    if (params[drop.phaseKey]) return drop.verify(contract, address, params, quantity);
    const wl = await this.checkWalletWhitelist(address, contract, { ...params, quantity });
    if (!wl.hasWL) throw Object.assign(new Error(wl.reason), { accessCode: wl.code });
    const max = await optional(contract, 'maxPerWallet');
    if (max != null || params.testOnly) {
      const used = await optional(contract, 'mintedBy', address);
      if (used == null || max == null) throw new Error('Cupo sin verificar');
      if (used + BigInt(quantity) > max) throw Object.assign(new Error('Cupo de la wallet insuficiente'), { accessCode: 'QUOTA' });
    }
    return wl;
  }

  async readBatch(items, read, tolerate = false) {
    const width = Math.min(10, this.opts.maxConcurrency);
    if (!Number.isSafeInteger(width) || width < 1) throw new Error('Concurrencia inválida');
    const results = [];
    for (let i = 0; i < items.length; i += width) {
      this.cancel.signal.throwIfAborted();
      const segment = await Promise.allSettled(items.slice(i, i + width).map(async (item, j) => read(item, i + j)));
      for (const entry of segment) {
        if (!tolerate && entry.status === 'rejected') throw entry.reason;
        results.push(tolerate ? entry : entry.value);
      }
    }
    return results;
  }

  async loadWalletAccess(wallets, params, endpoint) {
    if (!endpoint || !this.backendFetcher) throw new Error('Falta la fuente de permisos individuales');
    params.perWalletData = {};
    const access = await this.readBatch(wallets, (w, walletIndex) =>
      this.backendFetcher.fetchForWallet(w.address, endpoint, { walletIndex, fresh: true }), true);
    access.forEach((result, i) => {
      params.perWalletData[wallets[i].address.toLowerCase()] =
        result.status === 'fulfilled' ? result.value : { accessFailed: true };
    });
  }

  async filterWhitelistedWallets(wallets, contract, params, quantity = 1) {
    if (!params.testOnly && !params.perWalletData && wallets.length > 1 && hasCredentials(params)) {
      return { usable: [], skipped: wallets.map(({ address }) => ({ address, code: 'MISSING_ACCESS',
        reason: 'Falta la prueba o firma individual: seleccioná una sola wallet para el acceso manual' })) };
    }
    const checks = await this.readBatch(wallets, w =>
      this.checkEligibility(contract, w.address, forWallet(params, w.address), quantity), true);
    const usable = [], skipped = [];
    checks.forEach((r, i) => {
      if (r.status === 'fulfilled') usable.push(wallets[i]);
      else skipped.push({ address: wallets[i].address, code: r.reason?.accessCode || 'UNVERIFIED',
        reason: r.reason?.message || 'Consulta de acceso fallida' });
    });
    return { usable, skipped };
  }

  buildCandidates(params, quantity) {
    const simple = { name: 'mint(uint256)', args: [quantity] };
    if (params.testOnly) return [simple];
    const proof = params.proof || [];
    if (params.signature && params.signature !== '0x') {
      return [{ name: 'mint(uint32,uint32,bytes32[],uint256,bytes)',
        args: [quantity, params.limit || 0, proof, params.timestamp || 0, params.signature] }];
    }
    if (proof.length) return ['mint', 'claim', 'whitelistMint', 'mintAllowlist'].map(name =>
      ({ name: `${name}(uint256,bytes32[])`, args: [quantity, proof] }));
    const candidates = [simple, { name: 'publicMint(uint256)', args: [quantity] },
      { name: 'safeMint(uint256)', args: [quantity] }];
    if (quantity === 1) candidates.push({ name: 'mint()', args: [] });
    return candidates;
  }

  async readPrice(contract, params) {
    const price = await optional(contract, 'mintPrice');
    if (params.publicDrop && (price != null || params.accessEndpoint || params.testOnly))
      throw new Error('Desactivá la autorización de fase pública para otros métodos');
    if (price == null && !params.testOnly) {
      const id = await optional(contract, 'getActiveClaimConditionId');
      if (id != null) {
        params[drop.phaseKey] = await drop.phase(contract, id, params);
        return params[drop.phaseKey].price;
      }
      const stats = await optional(contract, 'getMintStats', ethers.ZeroAddress);
      if (stats != null) {
        const phase = await seaDrop.inspect(contract, params, this.net.chainId);
        if (stats[1] >= stats[2]) throw new Error('Suministro insuficiente');
        params[drop.phaseKey] = { ...phase, remaining: stats[2] - stats[1] };
        return phase.price;
      }
    }
    if (typeof price !== 'bigint' || price < 0n) throw new Error('Precio sin verificar');
    if (price > priceLimit(params.price)) throw new Error(`Precio ${ethers.formatEther(price)} superior al máximo autorizado`);
    if (params.unitWei != null && params.unitWei !== price) throw new Error('El precio cambió');
    return price;
  }

  async simulateMint(contract, wallet, params, quantity) {
    const value = await this.readPrice(contract, params) * BigInt(validateQuantity(quantity));
    const candidates = params[preparedCalls]?.get(wallet.address.toLowerCase()) ?? this.buildCandidates(params, quantity);
    for (const c of candidates) {
      try {
        const data = c.data ?? contract.interface.encodeFunctionData(c.name, c.args);
        await this.provider.call({ to: contract.target, data, value, from: wallet.address });
        return { ok: true, method: c.name, data, value };
      } catch (err) {
        if (err.code !== 'CALL_EXCEPTION') throw err;
      }
    }
    return { ok: false, value };
  }

  async computeGasConfig(mode) {
    const g = this.net.gas;
    const fee = await this.provider.getFeeData();
    const safe = mode === 'safe' || (mode !== 'race' && this.config.gas.mode === 'SAFE');
    const mult = BigInt(mode === 'instant' ? 200 : safe ? this.config.gas.safe_multiplier_pct : this.config.gas.race_multiplier_pct);
    const limit = ethers.parseUnits(g.maxFeePerGas, 'gwei');
    // A missing fee field is not enough to downgrade to legacy gas.
    if (this.net.chainId !== 10143 && fee.maxFeePerGas == null && fee.maxPriorityFeePerGas == null &&
        typeof fee.gasPrice === 'bigint' && fee.gasPrice > 0n) {
      const block = await this.provider.getBlock('latest');
      if (!block || block.baseFeePerGas !== null) throw new Error('Gas sin verificar');
      const gasPrice = fee.gasPrice * mult / 100n;
      if (gasPrice <= 0n || gasPrice > limit) throw new Error('Tarifa de gas fuera del máximo de la red configurada');
      return { gasLimit: BigInt(g.gasLimit), gasPrice, type: 0 };
    }
    if (!fee.maxFeePerGas || fee.maxPriorityFeePerGas == null) throw new Error('Gas sin verificar');
    const maxFeePerGas = fee.maxFeePerGas * mult / 100n;
    const tip = fee.maxPriorityFeePerGas * mult / 100n;
    if (maxFeePerGas <= 0n || maxFeePerGas > limit) {
      throw new Error('Tarifa de gas fuera del máximo de la red configurada');
    }
    const ceiling = ethers.parseUnits(g.maxPriorityFeePerGas, 'gwei');
    if (tip < 0n || ceiling < 0n) throw new Error('Prioridad de gas inválida');
    const maxPriorityFeePerGas = [tip, ceiling, maxFeePerGas].reduce((a, b) => a < b ? a : b);
    return { gasLimit: BigInt(g.gasLimit), maxFeePerGas, maxPriorityFeePerGas, type: 2 };
  }

  async mintSingleWallet({ params, wallet, quantity, walletIndex, mode }) {
    validateQuantity(quantity);
    const chainId = await this.verifyProviderNetwork();
    params = { ...params, testOnly: chainId === 10143 || params.testOnly, preview: params.preview !== false };
    const target = await this.validateContractAddress(params.contract, params.testOnly, params);
    if (wallet.provider !== this.provider) throw new Error('Proveedor distinto en la wallet');
    const address = ethers.getAddress(wallet.address);
    const scope = { chainId, contract: target, address, quantity };
    const prior = this.pending.read(scope);
    if (prior) {
      return { success: false, pending: true, txHash: prior.hash,
        reason: 'Intento anterior; revisar antes de repetir' };
    }
    const contract = new ethers.Contract(target, DEFAULT_MINT_ABI, this.provider);
    await this.verifyCollection(contract);
    const status = params[drop.phaseKey] ? { available: true } : await this.checkMintAvailability(contract, quantity, params.testOnly);
    if (!status.available) throw new Error(status.reason);
    const local = forWallet(params, address);
    const checked = await this.checkEligibility(contract, address, local, quantity);
    const gas = await this.computeGasConfig(mode);
    const rate = gas.maxFeePerGas ?? gas.gasPrice;
    if (!params.preview && params.feeCeiling != null && rate > params.feeCeiling) {
      throw new Error('El gas subió por encima del presupuesto por wallet');
    }
    const phase = local[drop.phaseKey];
    let sim;
    if (phase?.seaDrop) sim = await seaDrop.simulate(contract, address, quantity, local, phase);
    else if (phase) sim = await drop.simulate(contract, address, local, checked);
    else sim = await this.simulateMint(contract, wallet, local, quantity);
    if (!sim.ok) throw new Error('Simulación revertida; envío cancelado');
    const data = sim.data;
    if (phase && !params.preview && (params.publicDrop !== true || !params.budget ||
        sim.value !== params.unitWei * BigInt(quantity))) throw new Error('Falta autorización o cambió el precio de fase');
    const tx = { to: sim.to ?? target, chainId, data, value: sim.value, ...gas };
    const [balance, estimate, nonce] = await Promise.all([
      this.provider.getBalance(address, 'pending'),
      this.provider.estimateGas({ ...tx, from: address }),
      this.provider.getTransactionCount(address, 'pending')
    ]);
    if (estimate <= 0n || estimate > gas.gasLimit) throw new Error('Gas estimado fuera del límite');
    if (balance < sim.value + gas.gasLimit * rate) throw new Error('Saldo insuficiente para precio y gas');
    if (!Number.isSafeInteger(nonce) || nonce < 0) throw new Error('Nonce inválido');
    await this.verifyProviderNetwork();
    this.cancel.signal.throwIfAborted();
    if (params.preview) return { simulated: true, method: sim.method, valueWei: String(sim.value),
      estimatedGasWei: String(estimate * rate),
      maxGasWei: String(gas.gasLimit * rate) };
    const result = await this.pending.withWallet(scope, async () => {
      const fresh = this.provider.send
        ? Number(BigInt(await this.provider.send('eth_getTransactionCount', [address, 'pending'])))
        : await this.provider.getTransactionCount(address, 'pending');
      if (fresh !== nonce) throw new Error('El nonce cambió; revisá el intento anterior');
      // Bypass the provider's short getCode cache at the signing boundary.
      const runtime = this.provider.send
        ? await this.provider.send('eth_getCode', [target, 'latest'])
        : await this.provider.getCode(target);
      if (ethers.keccak256(runtime) !== params.codeHash) throw new Error('El código del contrato cambió; firma cancelada');
      if (phase) {
        const again = await this.checkEligibility(contract, address, local, quantity);
        const check = phase.seaDrop ? await seaDrop.simulate(contract,address,quantity,local,phase)
          : await drop.simulate(contract,address,local,again);
        if (check.data !== data || check.value !== tx.value || (check.to ?? target) !== tx.to)
          throw new Error('Cambió la operación de mint');
      }
      await this.verifyProviderNetwork();
      this.cancel.signal.throwIfAborted();
      params.reserveCost?.(sim.value + gas.gasLimit * rate);
      const signed = await wallet.signTransaction({ ...tx, nonce });
      this.cancel.signal.throwIfAborted();
      return this.pending.submit(this.provider, { ...scope, nonce }, signed, walletIndex);
    });
    if (result.pending) return result;
    const block = result.receipt.blockNumber;
    broadcast('tx-confirmed', { walletIndex, address, hash: result.txHash, block });
    return { success: true, txHash: result.txHash, block, method: sim.method };
  }

  async executeParallelMint({ params, wallets, quantity, mode }) {
    validateQuantity(quantity);
    const results = [], pending = [], errors = [], simulated = [];
    const max = this.opts.maxConcurrency;
    if (!Number.isSafeInteger(max) || max < 1) throw new Error('Concurrencia inválida');
    const cfg = this.config.parallel;
    let width = cfg.adaptive_scaling ? Math.min(max, cfg.min_concurrent || 1) : max;
    if (!Number.isSafeInteger(width) || width < 1) throw new Error('Lote inválido');
    for (let i = 0; i < wallets.length && !this.stopRequested;) {
      const batch = wallets.slice(i, i + width);
      const settled = await Promise.allSettled(batch.map(async (w, j) => {
        if (w.wallet?.address?.toLowerCase() !== w.address.toLowerCase()) throw new Error('Wallet incorrecta');
        return this.mintSingleWallet({ params, wallet: w.wallet, quantity, walletIndex: i + j, mode });
      }));
      settled.forEach((s, j) => {
        const address = batch[j].address;
        if (s.status === 'rejected') errors.push({ address, error: s.reason.shortMessage || s.reason.message });
        else {
          const group = s.value.pending ? pending : s.value.simulated ? simulated : results;
          group.push({ address, ...s.value });
        }
      });
      i += batch.length;
      if (cfg.adaptive_scaling) {
        width = settled.every(s => s.status === 'fulfilled' && !s.value.pending)
          ? Math.min(max, Math.ceil(width * 1.5)) : Math.max(1, Math.floor(width / 2));
      }
      if (i < wallets.length) await new Promise(r => setTimeout(r, cfg.delay_between_batches_ms));
    }
    return { results, pending, errors, simulated, stopped: this.stopRequested };
  }

  async runWithMonitoring({ params, wallets, quantity, mode }) {
    validateQuantity(quantity);
    const chainId = await this.verifyProviderNetwork();
    params = { ...params, testOnly: chainId === 10143 || params.testOnly, preview: params.preview !== false };
    if (mode === 'watch' && (!params.preview || params.mintPageUrl)) {
      throw new Error('Vigilar solo permite simular por contrato, sin URL');
    }
    const target = await this.validateContractAddress(params.contract, params.testOnly, params);
    const lock = this.operationLock.acquire({ chainId, contract: target, quantity });
    try {
      this.cancel.signal.throwIfAborted();
      const unique = new Set();
      const prior = [];
      for (const w of wallets) {
        const address = ethers.getAddress(w.address);
        if (unique.has(address)) throw new Error('Wallet repetida en el lote');
        unique.add(address);
        const record = this.pending.read({ chainId, contract: target, address });
        if (record) prior.push(record);
      }
      // Reconcile even if the sale has closed or the previous mint exhausted the wallet's quota.
      // Never mix a recovery run with new signatures from other wallets.
      if (prior.length) {
        const recovered = await this.readBatch(prior, record => this.pending.reconcile(this.provider, record, this.cancel.signal));
        for (const r of recovered) {
          emit(`${short(r.address)}: ${r.reason || r.error || 'NFT anterior confirmado'} ${r.txHash}`, r.success ? 'ok' : 'warn');
        }
        return { recovered: true, results: recovered.filter(r => r.success), errors: recovered.filter(r => r.error),
          pending: recovered.filter(r => r.pending), skipped: wallets.filter(w => !prior.some(r =>
            r.address === ethers.getAddress(w.address))).map(w => ({ address: w.address, reason: 'Solo conciliación' })),
          simulated: [], success: false };
      }
      const contract = new ethers.Contract(target, DEFAULT_MINT_ABI, this.provider);
      await this.verifyCollection(contract);
      params.contract = target;
      params.unitWei = await this.readPrice(contract, params);
      emit(`Precio por NFT: ${ethers.formatEther(params.unitWei)} ${this.net.currency || ''}`, 'info');
      const phase = params[drop.phaseKey];
      if (phase) emit(phase.seaDrop ? 'SeaDrop v1 · fase pública' : `Fase de claim ${phase.id}`, 'info');
      let status = phase ? { available: true, reason: phase.seaDrop ? 'SeaDrop público' : `Fase de claim ${phase.id}`,
        remaining: String(phase.remaining) } : await this.checkMintAvailability(contract, quantity, params.testOnly);
      broadcast('availability', status);
      if (status.wait && !params.accessEndpoint && !params.mintPageUrl && !params.perWalletData && !params.proof?.length && !params.signature &&
          (mode === 'watch' || (mode === 'monitor' && !params.preview))) {
        // Only encode static arguments. Price, eligibility, nonce and fees remain live.
        params[preparedCalls] = new Map(wallets.map(({ address }) => [
          address.toLowerCase(), this.buildCandidates(forWallet(params, address), quantity)
            .map(c => ({ ...c, data: contract.interface.encodeFunctionData(c.name, c.args) }))
        ]));
        emit(`Llamadas preparadas para ${wallets.length} wallets, sin firmar`, 'info');
      }
      if (status.wait && mode === 'watch') {
        emit(`${status.reason}. Vigilando la apertura sin firmar…`, 'info');
        status = await this.waitForMint(contract, params, this.opts.watchIntervalMs, quantity);
        if (status.available) emit('Apertura detectada. Simulando el lote…', 'ok');
      }
      if (!status.available && params.preview && (params.testOnly || status.wait)) {
        const { usable, skipped } = await this.filterWhitelistedWallets(wallets, contract, params, quantity);
        const eligible = usable.map(w => w.address);
        for (const address of eligible) emit(`${short(address)}: autorizada con cupo. ${status.reason}`, 'info');
        for (const r of skipped) emit(`${short(r.address)}: ${r.reason}`, 'warn');
        return { success: false, preview: true, profileVerified: !!params.testOnly, reason: status.reason, eligible, skipped,
          results: [], pending: [], errors: [], simulated: [] };
      }
      if (status.wait && mode === 'monitor' && !params.preview) {
        emit(`${status.reason}. Esperando apertura…`, 'info');
        status = await this.waitForMint(contract, params, this.opts.intervalMs, quantity);
      }
      if (!status.available) throw new Error(status.reason);

      if (params.accessEndpoint && !params.testOnly) {
        await this.loadWalletAccess(wallets, params, params.accessEndpoint);
      } else if (this.backendFetcher && params.mintPageUrl && !params.testOnly) {
        const endpoint = await this.backendFetcher.detectEndpoint(params.mintPageUrl);
        if (endpoint) await this.loadWalletAccess(wallets, params, endpoint);
      }
      const started = performance.now();
      const { usable, skipped } = await this.filterWhitelistedWallets(wallets, contract, params, quantity);
      if (this.config.parallel.priority_by_balance && usable.length > 1) {
        const balances = new Map(await this.readBatch(usable, async w => [w, await this.provider.getBalance(w.address)]));
        usable.sort((a, b) => balances.get(a) === balances.get(b) ? 0 : balances.get(a) > balances.get(b) ? -1 : 1);
      }
      if (status.remaining != null) {
        const slots = BigInt(status.remaining) / BigInt(quantity);
        if (slots < usable.length) {
          for (const w of usable.splice(Number(slots))) skipped.push({ address: w.address, reason: 'Suministro insuficiente' });
        }
      }
      // Reserve an equal worst-case allowance for every eligible wallet before
      // any concurrent signing. A later fee increase cannot exhaust the batch cap.
      if (!params.preview && params.budget != null && usable.length) {
        const perWallet = priceLimit(params.budget) / BigInt(usable.length);
        const gas = await this.computeGasConfig(mode);
        const remaining = perWallet - params.unitWei * BigInt(quantity);
        if (remaining < gas.gasLimit * (gas.maxFeePerGas ?? gas.gasPrice)) throw new Error('Presupuesto insuficiente para precio y gas');
        params.feeCeiling = remaining / gas.gasLimit;
      }
      const batch = await this.executeParallelMint({ params, wallets: usable, quantity, mode });
      const elapsedMs = Math.round(performance.now() - started);
      emit(`Validación y ${params.preview ? 'simulación' : 'ejecución'} del lote: ${elapsedMs} ms`, 'info');
      const summary = { ...batch, skipped, elapsedMs, preview: !!params.preview, success: batch.results.length > 0,
        profileVerified: chainId === 10143, sale: status.reason };
      for (const r of [...skipped, ...batch.errors, ...batch.pending]) {
        emit(`${short(r.address)}: ${r.reason || r.error} ${r.txHash || ''}`, 'warn');
      }
      for (const r of batch.results) emit(`${short(r.address)}: NFT confirmado ${r.txHash}`, 'ok');
      for (const r of batch.simulated) emit(`${short(r.address)}: simulación OK, NFT ${ethers.formatEther(r.valueWei)} + gas máximo ${ethers.formatEther(r.maxGasWei)} ${this.net.currency}`, 'info');
      return summary;
    } finally {
      lock.release();
    }
  }

  // An external mint is only a trigger. Never replay another wallet's calldata or fees.
  async runMirrorMint(options) {
    if (hasCredentials(options) || options.perWalletData || options.mintPageUrl) {
      throw new Error('El modo espejo no admite credenciales individuales ni URL; usá la simulación directa');
    }
    const { contractAddress, wallets, quantity = 1, price = '0', preview = true, budget, reserveCost } = options;
    validateQuantity(quantity);
    await this.verifyProviderNetwork();
    const params = { price, preview, budget, reserveCost, testOnly: this.net.chainId === 10143 };
    const contract = await this.validateContractAddress(contractAddress, params.testOnly, params);
    params.contract = contract;
    if (!preview) {
      const source = new ethers.Contract(contract, DEFAULT_MINT_ABI, this.wsProvider || this.provider);
      const filter = source.filters.Transfer(ethers.ZeroAddress);
      const { signal } = this.cancel;
      let timer, onMint, onStop;
      try {
        await new Promise((resolve, reject) => {
          signal.throwIfAborted();
          onMint = () => resolve();
          onStop = () => reject(signal.reason);
          signal.addEventListener('abort', onStop, { once: true });
          timer = setTimeout(() => reject(new Error('Tiempo de espera agotado')), this.opts.mirrorTimeoutMs);
          source.on(filter, onMint).catch(reject);
        });
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onStop);
        if (onMint) await source.off(filter, onMint);
      }
    }
    return this.runWithMonitoring({ params, wallets, quantity, mode: 'safe' });
  }
}

module.exports = { MintEngine, DEFAULT_MINT_ABI, validateQuantity, chainIdNumber };
