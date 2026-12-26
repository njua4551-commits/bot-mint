'use strict';

const { priceLimit } = require('./validation');

// A synchronous debit before signing keeps concurrent wallets inside the cap.
// An uncertain broadcast must never restore spending power.
class SessionLimit {
  #chains = new Map();

  status(chainId) {
    const entry = this.#chains.get(chainId);
    if (!entry) return null;
    return { chainId, limitWei: String(entry.limit), reservedWei: String(entry.reserved),
      remainingWei: String(entry.limit - entry.reserved) };
  }

  authorize(chainId, cap, budget) {
    const limit = priceLimit(cap);
    const entry = this.#chains.get(chainId) || { limit, reserved: 0n };
    if (limit <= 0n || limit !== entry.limit) throw new Error('Verificá el límite de sesión para esta red');
    if (budget <= 0n || budget > limit - entry.reserved) throw new Error('El lote excede el saldo disponible del límite de sesión');
    let available = budget;
    return cost => {
      const active = this.#chains.get(chainId) || entry;
      if (active.limit !== limit || typeof cost !== 'bigint' || cost <= 0n ||
          cost > available || cost > limit - active.reserved) {
        throw new Error('Límite de lote o sesión superado');
      }
      available -= cost;
      active.reserved += cost;
      this.#chains.set(chainId, active);
    };
  }
}

module.exports = { SessionLimit };
