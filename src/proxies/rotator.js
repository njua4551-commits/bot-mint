/**
 * Proxy Rotator con soporte real (Node.js)
 * ----------------------------------------
 * Rotación por índice de wallet + tracking de fallos (backoff).
 * Los proxies inválidos (>=3 fallos) se marcan como "dead" y se saltan.
 */

'use strict';

class ProxyRotator {
  constructor(list = []) {
    this.proxies = [];
    this.failCount = new Map();
    this.dead = new Set();
    list.forEach(p => this.add(p));
  }

  add(raw) {
    if (!raw) return;
    let url = String(raw).trim();
    if (!url) return;
    // Aceptar ip:port bare → http://
    if (!/^(http|https|socks4|socks5):\/\//i.test(url) && /^[\d.]+:\d+$/.test(url)) {
      url = 'http://' + url;
    }
    if (!/^(http|https|socks4|socks5):\/\//i.test(url)) return;
    this.proxies.push(url);
  }

  size() {
    return this.proxies.length;
  }

  liveSize() {
    return this.proxies.filter(p => !this.dead.has(p)).length;
  }

  clear() {
    this.proxies = [];
    this.failCount.clear();
    this.dead.clear();
  }

  /**
   * Devuelve el proxy para una wallet dada (rotación circular).
   * Si el elegido está muerto, avanza al siguiente vivo.
   */
  forWallet(walletIndex) {
    if (this.proxies.length === 0) return null;
    const start = walletIndex % this.proxies.length;
    for (let i = 0; i < this.proxies.length; i++) {
      const idx = (start + i) % this.proxies.length;
      const p = this.proxies[idx];
      if (!this.dead.has(p)) return p;
    }
    return null; // todos muertos
  }

  markFail(proxy) {
    if (!proxy) return;
    const n = (this.failCount.get(proxy) || 0) + 1;
    this.failCount.set(proxy, n);
    if (n >= 3) this.dead.add(proxy);
  }

  markOk(proxy) {
    if (!proxy) return;
    this.failCount.delete(proxy);
    this.dead.delete(proxy);
  }

  toJSON() {
    return {
      count: this.proxies.length,
      live: this.liveSize(),
      dead: this.dead.size
    };
  }
}

module.exports = { ProxyRotator };
