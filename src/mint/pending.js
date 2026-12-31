'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Contract, getAddress, isHexString, keccak256 } = require('ethers');
const { broadcast } = require('../util/logger');
const { validateQuantity, mintedTokens } = require('./validation');

async function checkReceipt(provider, receipt, scope) {
  try {
    if (Number((await provider.getNetwork()).chainId) !== scope.chainId) return 'Red distinta al confirmar';
    if (receipt.status === 0) return null;
    const ids = mintedTokens(receipt, scope);
    if (!ids.length || !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0) {
      return 'Recibo sin los NFT esperados; revisar';
    }
    const nft = new Contract(scope.contract, ['function ownerOf(uint256) view returns (address)'], provider);
    for (const token of ids) {
      const owner = await nft.ownerOf(token, { blockTag: receipt.blockNumber });
      if (owner !== getAddress(scope.address)) return 'El propietario del NFT no coincide; revisar';
    }
    return null;
  } catch { return 'Propiedad sin verificar; reenvío bloqueado'; }
}

// Race only read-only RPCs: a late response must never release a reservation.
async function boundedRead(read, signal) {
  if (signal?.aborted) return;
  let timer, stop;
  const interrupted = new Promise(resolve => {
    stop = () => resolve(undefined);
    timer = setTimeout(stop, 8000);
    signal?.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([interrupted, read()]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

async function readReceipt(provider, hash) {
  try {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt?.hash === hash && [0, 1].includes(receipt.status)) return receipt;
  } catch {}
}

async function resolveKnownTransaction(provider, hash) {
  const receipt = await readReceipt(provider, hash);
  if (receipt) return { state: receipt.status ? 'confirmed' : 'reverted', receipt };
  try {
    const transaction = await provider.getTransaction(hash);
    if (transaction?.hash === hash) return { state: 'pending', transaction };
  } catch {}
  return { state: 'unknown' };
}

// One outstanding attempt per contract and wallet, even if the quantity changes.
// Never persist private keys, signatures, calldata or a signed transaction.
class Pending {
  constructor(dir = path.resolve(__dirname, '../../.mint-pending')) {
    this.dir = dir;
  }

  file({ chainId, contract, address }) {
    if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error('Red inválida');
    return path.join(this.dir, `${chainId}-${getAddress(contract)}-${getAddress(address)}.json`);
  }

  lock(name) {
    // flock attaches to the inherited open file description, not the helper PID.
    // Keep the inode stable: unlinking it while locked can admit a second signer.
    const dir = path.join(this.dir, '.locks');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(path.join(this.dir, name))) throw new Error('Bloqueo anterior sin resolver');
    const fd = fs.openSync(path.join(dir, name), 'a', 0o600);
    try {
      const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      if (result.status === 1) throw new Error('Wallet ocupada en esta red');
      if (result.status !== 0) throw new Error('No se pudo bloquear con flock; envío cancelado');
      return fd;
    } catch (error) { fs.closeSync(fd); throw error; }
  }

  async withWallet(scope, action) {
    const { chainId } = scope;
    const address = getAddress(scope.address);
    const fd = this.lock(`${chainId}-${address}.signing`);
    try {
      const pending = fs.readdirSync(this.dir).some(name =>
        name.startsWith(`${chainId}-`) && name.endsWith(`-${address}.json`));
      if (pending) throw new Error('Wallet con un intento pendiente en esta red; conciliá el contrato anterior');
      return await action();
    } finally { fs.closeSync(fd); }
  }

  read(scope) {
    try {
      const record = JSON.parse(fs.readFileSync(this.file(scope), 'utf8'));
      validateQuantity(record.quantity);
      if (!isHexString(record.hash, 32) || this.file(record) !== this.file(scope) ||
          !Number.isSafeInteger(record.nonce) || record.nonce < 0) throw new Error('Registro inválido');
      return record;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error('Registro pendiente ilegible: envío bloqueado');
    }
  }

  release(scope, hash) {
    // Only one reconciler can compare and remove at a time (CLI and panel can overlap).
    const file = this.file(scope);
    const fd = this.lock(`${path.basename(file)}.releasing`);
    try {
      if (this.read(scope)?.hash === hash) fs.unlinkSync(file);
    } finally {
      fs.closeSync(fd);
    }
  }

  async reconcile(provider, record, signal) {
    const { hash, address, nonce } = record;
    const base = { address, txHash: hash, nonce, quantity: record.quantity };
    const found = await boundedRead(() => resolveKnownTransaction(provider, hash), signal);
    const stopped = { ...base, pending: true, reason: 'Revisión interrumpida; reenvío bloqueado' };
    if (!found || signal?.aborted) return stopped;
    const { receipt: initial, state } = found;
    let receipt = initial;
    if (state === 'pending' && !signal?.aborted) {
      // Let the provider's short cache expire. Never rebroadcast during recovery.
      const { setTimeout: delay } = require('node:timers/promises');
      try { await delay(500, undefined, { signal }); }
      catch (err) { if (!signal?.aborted) throw err; }
      receipt = await boundedRead(() => readReceipt(provider, hash), signal);
    }
    if (signal?.aborted) return stopped;
    if (receipt) {
      const reason = await boundedRead(() => checkReceipt(provider, receipt, record), signal);
      if (signal?.aborted || reason === undefined) return stopped;
      if (reason) return { ...base, pending: true, reason };
      this.release(record, hash);
      return receipt.status === 1
        ? { ...base, success: true, block: receipt.blockNumber }
        : { ...base, error: 'Intento anterior revertido' };
    }
    let reason = state === 'pending' ? 'Hash localizado sin recibo' : 'Sin recibo';
    try {
      const latest = await boundedRead(() => provider.getTransactionCount(address, 'latest'), signal);
      if (latest === undefined) return stopped;
      if (latest > nonce) reason = 'Nonce ya consumido; posible reemplazo';
      else if (await boundedRead(() => provider.getTransactionCount(address, 'pending'), signal) > nonce) reason = 'Nonce pendiente';
    } catch {}
    return { ...base, pending: true, reason: `${reason}; reenvío bloqueado` };
  }

  reserve(scope, hash) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(scope);
    const temp = path.join(this.dir, `.${randomUUID()}.tmp`);
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...scope, hash }));
      fs.fsyncSync(fd);
      fs.linkSync(temp, file); // Atomic create without replacing a concurrent reservation.
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(temp);
    }
    const directory = fs.openSync(this.dir, 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }

  async submit(provider, scope, signed, walletIndex) {
    const hash = keccak256(signed);
    this.reserve(scope, hash);
    let receipt;
    try {
      const tx = await provider.broadcastTransaction(signed);
      if (tx.hash !== hash) throw new Error('Hash distinto');
      broadcast('tx-sent', { walletIndex, address: scope.address, hash });
      receipt = await tx.wait(1, 30000);
    } catch {
      // The RPC may have accepted the transaction even without a response.
      try { receipt = await provider.getTransactionReceipt(hash); } catch {}
    }
    if (receipt?.hash !== hash || ![0, 1].includes(receipt.status)) {
      return { success: false, pending: true, txHash: hash, reason: 'Sin confirmar; reenvío bloqueado' };
    }
    const reason = await checkReceipt(provider, receipt, scope);
    if (reason) return { success: false, pending: true, txHash: hash, reason };
    this.release(scope, hash);
    if (receipt.status === 0) throw new Error(`TX revertida: ${hash}`);
    return { receipt, txHash: hash };
  }
}

module.exports = { Pending, resolveKnownTransaction };
