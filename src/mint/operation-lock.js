'use strict';

/**
 * Keeps concurrent mint runs from sharing an ambiguous scope.  The key is
 * deliberately made from the network, contract and quantity, so callers
 * cannot accidentally reuse state from another operation.
 */
class OperationLock {
  constructor() {
    this.active = new Set();
  }

  key({ chainId, contract, quantity }) {
    return `${Number(chainId)}:${String(contract).toLowerCase()}:${quantity}`;
  }

  acquire(scope) {
    const key = this.key(scope);
    if (this.active.has(key)) {
      throw new Error(`Operación ya activa: red=${scope.chainId}, contrato=${scope.contract}, cantidad=${scope.quantity}`);
    }
    this.active.add(key);
    let released = false;
    return {
      key,
      release: () => {
        if (!released) {
          released = true;
          this.active.delete(key);
        }
      }
    };
  }
}

module.exports = { OperationLock };
