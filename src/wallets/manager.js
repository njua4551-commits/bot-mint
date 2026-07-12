/**
 * WalletManager (backend)
 * -----------------------
 * A diferencia del original monad-nft-sniper (que solo leía .env), este
 * gestor acepta private keys inyectadas en runtime desde el panel visual
 * o desde .env. Las private keys NUNCA se persisten en el servidor —
 * el cifrado local vive en el navegador (AES-GCM + PBKDF2).
 */

'use strict';

const { ethers } = require('ethers');

class WalletManager {
  constructor() {
    this.wallets = []; // [{ address, privateKey, wallet:Wallet }]
  }

  count() {
    return this.wallets.length;
  }

  /**
   * Carga wallets desde una lista de private keys. Provider se inyecta después.
   * Devuelve { added, skipped, invalid }.
   */
  loadFromKeys(keys, provider = null) {
    const out = { added: 0, skipped: 0, invalid: 0 };
    const existing = new Set(this.wallets.map(w => w.address.toLowerCase()));

    for (let raw of keys) {
      let pk = String(raw || '').trim();
      if (!pk) continue;
      if (!pk.startsWith('0x')) pk = '0x' + pk;
      try {
        const w = new ethers.Wallet(pk, provider);
        if (existing.has(w.address.toLowerCase())) {
          out.skipped++;
          continue;
        }
        this.wallets.push({ address: w.address, privateKey: pk, wallet: w });
        existing.add(w.address.toLowerCase());
        out.added++;
      } catch (_) {
        out.invalid++;
      }
    }

    return out;
  }

  /**
   * Vuelve a conectar todas las wallets a un provider nuevo (cambio de red).
   */
  rebindProvider(provider) {
    this.wallets = this.wallets.map(w => ({
      address: w.address,
      privateKey: w.privateKey,
      wallet: new ethers.Wallet(w.privateKey, provider)
    }));
  }

  clear() {
    this.wallets = [];
  }

  remove(address) {
    const before = this.wallets.length;
    this.wallets = this.wallets.filter(
      w => w.address.toLowerCase() !== String(address || '').toLowerCase()
    );
    return before !== this.wallets.length;
  }

  publicList() {
    return this.wallets.map((w, i) => ({ index: i, address: w.address }));
  }

  async checkBalances(provider) {
    if (!provider) return [];
    const results = await Promise.allSettled(
      this.wallets.map(w => provider.getBalance(w.address))
    );
    return this.wallets.map((w, i) => {
      const r = results[i];
      if (r.status === 'fulfilled') {
        const eth = parseFloat(ethers.formatEther(r.value));
        return {
          address: w.address,
          balance: eth.toFixed(6),
          balanceWei: r.value.toString(),
          ok: eth > 0.001
        };
      }
      return { address: w.address, balance: '0', balanceWei: '0', ok: false, error: r.reason?.message };
    });
  }

  /** Solo para CLI: carga desde process.env */
  loadFromEnv(provider = null) {
    const keys = [];
    let i = 1;
    while (process.env[`PRIVATE_KEY_${i}`]) {
      keys.push(process.env[`PRIVATE_KEY_${i}`]);
      i++;
    }
    return this.loadFromKeys(keys, provider);
  }
}

module.exports = { WalletManager };
