/**
 * BackendFetcher — v3.2
 * ---------------------
 * INGENIERÍA INVERSA automática del backend de una página de mint.
 *
 * Responsabilidades:
 *   1) Descargar el HTML de la página del mint + los bundles JS enlazados.
 *   2) Escanear los assets para detectar el endpoint interno de la API
 *      (REST, GraphQL o WebSocket) y su método/ruta.
 *   3) Para cada wallet, obtener del backend los datos específicos:
 *        salt, signature, proof, timestamp, nonce, merkleRoot, limit.
 *   4) Manejo de rate-limit con back-off exponencial + jitter.
 *   5) Rotación de proxies (usa ProxyRotator existente).
 *   6) Cache por wallet — si ya tenemos los datos frescos, no repetir.
 *
 * Uso:
 *   const bf = new BackendFetcher({ proxyRotator, config, logger });
 *   const endpoint = await bf.detectEndpoint(mintPageUrl);
 *   const data = await bf.fetchForWallet(walletAddress, endpoint);
 */

'use strict';

const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { emit } = require('../util/logger');

// ---------------------------------------------------------------------
// Heurísticas de descubrimiento
// ---------------------------------------------------------------------

// URLs que "huelen" a endpoint de firmas / whitelist / proof
const ENDPOINT_HINTS = [
  /\/api\/[a-z0-9\-_/]*signature/i,
  /\/api\/[a-z0-9\-_/]*sign/i,
  /\/api\/[a-z0-9\-_/]*whitelist/i,
  /\/api\/[a-z0-9\-_/]*allowlist/i,
  /\/api\/[a-z0-9\-_/]*mint/i,
  /\/api\/[a-z0-9\-_/]*proof/i,
  /\/api\/[a-z0-9\-_/]*eligibility/i,
  /\/api\/[a-z0-9\-_/]*claim/i,
  /\/api\/v\d+\/[a-z0-9\-_/]+/i,
  /\/graphql\b/i,
  /wss?:\/\/[^\s"'`]+/i
];

// Regex para extraer URLs desde HTML/JS
const URL_REGEX = /["'`](\/[a-z0-9\-_/.]+|https?:\/\/[a-z0-9\-_.:/]+|wss?:\/\/[a-z0-9\-_.:/]+)["'`]/gi;

// Regex para adivinar el método a partir de la vecindad
const POST_HINT_REGEX = /method\s*:\s*["']POST["']|fetch\([^)]*method\s*:\s*["']POST/i;

// Campos que buscamos en la respuesta del backend
const FIELD_ALIASES = {
  salt:       ['salt', 'nonce_salt'],
  signature:  ['signature', 'sig', 'signedMessage', 'signed'],
  proof:      ['proof', 'merkleProof', 'merkle_proof', 'proofs'],
  timestamp:  ['timestamp', 'ts', 'expiresAt', 'expires_at', 'validUntil'],
  nonce:      ['nonce', 'userNonce', 'user_nonce'],
  merkleRoot: ['merkleRoot', 'merkle_root', 'root'],
  limit:      ['limit', 'maxPerWallet', 'max_per_wallet', 'allowed', 'mintLimit']
};

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function agentForProxy(proxyUrl) {
  if (!proxyUrl) return null;
  if (/^socks/i.test(proxyUrl)) return new SocksProxyAgent(proxyUrl);
  return new HttpsProxyAgent(proxyUrl);
}

function pickField(obj, aliases) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of aliases) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  // buscar recursivamente 1 nivel
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const r = pickField(v, aliases);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

function normalizeBackendResponse(raw) {
  const out = {};
  for (const [k, aliases] of Object.entries(FIELD_ALIASES)) {
    const v = pickField(raw, aliases);
    if (v !== undefined) out[k] = v;
  }
  // Normalizaciones ligeras
  if (out.proof && !Array.isArray(out.proof)) {
    if (typeof out.proof === 'string' && out.proof.includes(',')) {
      out.proof = out.proof.split(',').map(s => s.trim());
    }
  }
  if (out.timestamp && typeof out.timestamp === 'string') {
    const n = parseInt(out.timestamp, 10);
    if (!isNaN(n)) out.timestamp = n;
  }
  if (out.limit && typeof out.limit === 'string') {
    const n = parseInt(out.limit, 10);
    if (!isNaN(n)) out.limit = n;
  }
  return out;
}

function absoluteUrl(base, maybeRelative) {
  try {
    return new URL(maybeRelative, base).toString();
  } catch (_) {
    return maybeRelative;
  }
}

// ---------------------------------------------------------------------
// Clase principal
// ---------------------------------------------------------------------

class BackendFetcher {
  /**
   * @param {Object} opts
   * @param {ProxyRotator} [opts.proxyRotator]
   * @param {Object}       [opts.config]  slice `backend` de mint-config.json
   */
  constructor({ proxyRotator = null, config = {} } = {}) {
    this.proxyRotator = proxyRotator;
    this.cfg = {
      endpoint_detection: 'auto',
      custom_endpoint: null,
      headers: {},
      retry_attempts: 3,
      timeout_ms: 5000,
      backoff_base_ms: 500,
      backoff_max_ms: 15000,
      cache_ttl_ms: 300000,
      user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      ...config
    };

    // Cache: address(lowercase) → { at, endpoint, data }
    this._cacheByWallet = new Map();
    // Cache: pageUrl → { at, endpoint }
    this._cacheByPage = new Map();
  }

  // ------------------------------------------------------------------
  // Fetch con proxy + retries + backoff exponencial
  // ------------------------------------------------------------------
  async _httpRequest({ url, method = 'GET', data = null, extraHeaders = {}, walletIndex = 0 }) {
    const headers = {
      'User-Agent': this.cfg.user_agent,
      Accept: 'application/json, text/plain, */*',
      ...(this.cfg.headers || {}),
      ...extraHeaders
    };

    let lastErr = null;
    for (let attempt = 1; attempt <= (this.cfg.retry_attempts || 3); attempt++) {
      const proxyUrl = this.proxyRotator ? this.proxyRotator.forWallet(walletIndex) : null;
      const agent = agentForProxy(proxyUrl);
      const axiosCfg = {
        url,
        method,
        headers,
        timeout: this.cfg.timeout_ms,
        maxRedirects: 0,
        maxContentLength: 2000000,
        validateStatus: () => true,
        ...(data !== null ? { data } : {}),
        ...(agent ? { httpAgent: agent, httpsAgent: agent, proxy: false } : {})
      };

      try {
        const res = await axios(axiosCfg);

        // Rate limit: 429 o 503 → backoff exponencial + jitter
        if (res.status === 429 || res.status === 503) {
          if (proxyUrl && this.proxyRotator) this.proxyRotator.markFail(proxyUrl);
          const delay = this._backoffDelay(attempt);
          emit(`⏳ Rate-limit ${res.status} (${url}) — backoff ${delay}ms (intento ${attempt})`, 'warn');
          await this._sleep(delay);
          lastErr = new Error(`HTTP ${res.status}`);
          continue;
        }

        if (res.status >= 400) {
          lastErr = new Error(`HTTP ${res.status}: ${JSON.stringify(res.data).slice(0, 200)}`);
          if (res.status >= 500) {
            if (proxyUrl && this.proxyRotator) this.proxyRotator.markFail(proxyUrl);
            await this._sleep(this._backoffDelay(attempt));
            continue;
          }
          // 4xx (excepto 429): no reintentamos, es error de request
          throw lastErr;
        }

        if (proxyUrl && this.proxyRotator) this.proxyRotator.markOk(proxyUrl);
        return res.data;
      } catch (e) {
        lastErr = e;
        if (proxyUrl && this.proxyRotator) this.proxyRotator.markFail(proxyUrl);
        // Errores de red / timeout → reintentar
        if (attempt < (this.cfg.retry_attempts || 3)) {
          await this._sleep(this._backoffDelay(attempt));
          continue;
        }
      }
    }
    throw lastErr || new Error('Fallo desconocido en _httpRequest');
  }

  _backoffDelay(attempt) {
    const base = this.cfg.backoff_base_ms || 500;
    const max = this.cfg.backoff_max_ms || 15000;
    const exp = base * Math.pow(2, attempt - 1);
    const jitter = Math.floor(Math.random() * (base / 2));
    return Math.min(exp + jitter, max);
  }

  _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // ------------------------------------------------------------------
  // 1) DETECCIÓN DEL ENDPOINT
  // ------------------------------------------------------------------

  /**
   * Detecta el endpoint del backend a partir de la URL de la página del mint.
   * Devuelve { url, method, type: 'rest'|'graphql'|'ws', pageUrl }.
   */
  async detectEndpoint(pageUrl) {
    // 0) Override manual
    if (this.cfg.custom_endpoint) {
      const type = /^wss?:/i.test(this.cfg.custom_endpoint)
        ? 'ws'
        : /\/graphql\b/i.test(this.cfg.custom_endpoint) ? 'graphql' : 'rest';
      return { url: this.cfg.custom_endpoint, method: 'POST', type, pageUrl };
    }
    if (this.cfg.endpoint_detection === 'off') {
      throw new Error('endpoint_detection=off y no se dio custom_endpoint');
    }

    // 1) Cache
    const cached = this._cacheByPage.get(pageUrl);
    if (cached && (Date.now() - cached.at) < this.cfg.cache_ttl_ms) {
      return { ...cached.endpoint, pageUrl };
    }

    emit(`🔎 BackendFetcher: analizando ${pageUrl}...`, 'info');

    // 2) Descargar HTML
    const html = await this._httpRequest({ url: pageUrl, method: 'GET' });
    const htmlStr = typeof html === 'string' ? html : JSON.stringify(html);

    // 3) Buscar URLs en el HTML
    const candidates = this._extractCandidates(htmlStr, pageUrl);

    // 4) Descargar los primeros N bundles JS y buscar también en ellos
    const jsUrls = this._extractScriptUrls(htmlStr, pageUrl).slice(0, 6);
    for (const jsUrl of jsUrls) {
      try {
        const js = await this._httpRequest({ url: jsUrl, method: 'GET' });
        const jsStr = typeof js === 'string' ? js : JSON.stringify(js);
        this._extractCandidates(jsStr, pageUrl, candidates, jsStr);
      } catch (_) { /* ignore individual bundle failures */ }
    }

    if (candidates.length === 0) {
      throw new Error('No se detectó ningún endpoint candidato en HTML/JS');
    }

    // 5) Rankear por hints y elegir el mejor
    const ranked = this._rankCandidates(candidates);
    const best = ranked[0];

    emit(`   ✅ Endpoint detectado: [${best.type.toUpperCase()}] ${best.method} ${best.url}`, 'ok');
    if (ranked.length > 1) {
      emit(`   ℹ️ Otros candidatos: ${ranked.slice(1, 4).map(r => r.url).join(' · ')}`, 'dim');
    }

    this._cacheByPage.set(pageUrl, { at: Date.now(), endpoint: best });
    return { ...best, pageUrl };
  }

  _extractScriptUrls(html, base) {
    const out = [];
    const rx = /<script[^>]+src=["']([^"']+)["']/gi;
    let m;
    while ((m = rx.exec(html)) !== null) {
      out.push(absoluteUrl(base, m[1]));
    }
    return out;
  }

  _extractCandidates(source, baseUrl, sink = [], contextForMethod = '') {
    const seen = new Set(sink.map(c => c.url));
    let m;
    URL_REGEX.lastIndex = 0;
    while ((m = URL_REGEX.exec(source)) !== null) {
      const raw = m[1];
      if (!raw) continue;
      const isWs = /^wss?:\/\//i.test(raw);
      const isHttp = /^https?:\/\//i.test(raw);
      const isRel = raw.startsWith('/');
      if (!isWs && !isHttp && !isRel) continue;

      const url = isWs || isHttp ? raw : absoluteUrl(baseUrl, raw);
      if (seen.has(url)) continue;

      // ¿Coincide con algún hint?
      let scored = 0;
      for (const rx of ENDPOINT_HINTS) if (rx.test(url)) { scored++; }
      if (scored === 0) continue;

      const type = isWs ? 'ws' : (/\/graphql\b/i.test(url) ? 'graphql' : 'rest');
      // Método: si vemos POST cerca en el JS, o si es /signature, es POST
      const ctx = contextForMethod || source;
      const nearPost = POST_HINT_REGEX.test(ctx) || /signature|sign|proof|claim|mint/i.test(url);
      const method = type === 'ws' ? 'WS' : (nearPost ? 'POST' : 'GET');

      sink.push({ url, method, type, score: scored });
      seen.add(url);
    }
    return sink;
  }

  _rankCandidates(list) {
    return list.slice().sort((a, b) => {
      // Prioridad: /signature > /proof > /whitelist|allowlist > /mint > /eligibility > graphql > ws
      const rank = (u) => {
        if (/\/signature|\/sign\b/i.test(u)) return 100;
        if (/\/proof/i.test(u)) return 90;
        if (/\/whitelist|\/allowlist/i.test(u)) return 80;
        if (/\/eligibility|\/claim/i.test(u)) return 70;
        if (/\/mint/i.test(u)) return 60;
        if (/\/graphql/i.test(u)) return 40;
        if (/^wss?:/i.test(u)) return 20;
        return 10;
      };
      return (rank(b.url) + b.score) - (rank(a.url) + a.score);
    });
  }

  // ------------------------------------------------------------------
  // 2) FETCH POR WALLET
  // ------------------------------------------------------------------

  /**
   * Pide al backend los datos específicos de una wallet.
   * Devuelve un objeto normalizado: { salt, signature, proof, timestamp, nonce, merkleRoot, limit }.
   * Cachea por wallet (dentro de cache_ttl_ms).
   */
  async fetchForWallet(walletAddress, endpoint, { walletIndex = 0, extraBody = {}, fresh = false } = {}) {
    if (!walletAddress) throw new Error('fetchForWallet: falta walletAddress');
    if (!endpoint || !endpoint.url) throw new Error('fetchForWallet: falta endpoint');
    const key = walletAddress.toLowerCase();

    const cached = this._cacheByWallet.get(key);
    if (!fresh && cached && (Date.now() - cached.at) < this.cfg.cache_ttl_ms && cached.endpoint === endpoint.url) {
      emit(`   💾 Cache backend: ${walletAddress.slice(0, 8)}...`, 'dim');
      return cached.data;
    }

    if (endpoint.type === 'ws') {
      // WebSocket no lo abrimos aquí — devolvemos endpoint sin datos y que el llamador decida.
      // Este es un fallback conservador; muchos backends aceptan REST también.
      emit(`   ⚠️ Endpoint es WS (${endpoint.url}) — se requiere handshake WS específico; devolviendo vacío`, 'warn');
      return {};
    }

    const body = {
      wallet: walletAddress,
      address: walletAddress,
      timestamp: Math.floor(Date.now() / 1000),
      ...extraBody
    };

    let raw;
    if (endpoint.type === 'graphql') {
      raw = await this._httpRequest({
        url: endpoint.url,
        method: 'POST',
        data: {
          query: `query($address:String!){ signature(address:$address){ salt signature proof timestamp nonce merkleRoot limit } }`,
          variables: { address: walletAddress }
        },
        walletIndex,
        extraHeaders: { 'Content-Type': 'application/json' }
      });
    } else if (endpoint.method === 'POST') {
      raw = await this._httpRequest({
        url: endpoint.url,
        method: 'POST',
        data: body,
        walletIndex,
        extraHeaders: { 'Content-Type': 'application/json' }
      });
    } else {
      // GET con ?wallet=0x...
      const u = new URL(endpoint.url);
      u.searchParams.set('wallet', walletAddress);
      u.searchParams.set('address', walletAddress);
      raw = await this._httpRequest({ url: u.toString(), method: 'GET', walletIndex });
    }

    const normalized = normalizeBackendResponse(raw);

    this._cacheByWallet.set(key, { at: Date.now(), endpoint: endpoint.url, data: normalized });
    return normalized;
  }

  /**
   * Invalida cache de una wallet (útil tras un fallo o cambio de fase).
   */
  invalidateWallet(walletAddress) {
    if (!walletAddress) return;
    this._cacheByWallet.delete(walletAddress.toLowerCase());
  }

  clearCache() {
    this._cacheByWallet.clear();
    this._cacheByPage.clear();
  }

  cacheStats() {
    return {
      wallets: this._cacheByWallet.size,
      pages: this._cacheByPage.size
    };
  }
}

module.exports = { BackendFetcher };
