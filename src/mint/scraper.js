/**
 * MintScraper (backend, sin CORS)
 * -------------------------------
 * En el navegador el scraper estaba limitado por CORS y tenía que rebotar
 * en 4 proxies públicos (poco fiables). En Node no hay CORS: hacemos el
 * request directo con axios + User-Agent realista.
 *
 * Extrae del HTML: contract, price, salt, signature, merkle proof, method,
 * ABI, mintActive, merkleRoot y datos de window.__* (SPAs React/Vue).
 */

'use strict';

const axios = require('axios');
const { emit } = require('../util/logger');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const CONTRACT_PATTERNS = [
  /contractAddress["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]{40})/i,
  /["']?(0x[a-fA-F0-9]{40})["']?,\s*["']?nft["']?/i,
  /nft\s*[:=]\s*["']?(0x[a-fA-F0-9]{40})/i,
  /collection\s*[:=]\s*["']?(0x[a-fA-F0-9]{40})/i,
  /to:\s*["']?(0x[a-fA-F0-9]{40})/i,
  /contract\s*[:=]\s*["']?(0x[a-fA-F0-9]{40})/i,
  /address\s*[:=]\s*["']?(0x[a-fA-F0-9]{40})/i,
  /CONTRACT_ADDRESS["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]{40})/i,
  /window\.__\w+__\s*=\s*.*?(0x[a-fA-F0-9]{40})/is,
  /"contract"[^}]*?(0x[a-fA-F0-9]{40})/i,
  /<meta[^>]*content=["']?(0x[a-fA-F0-9]{40})/i
];

const PRICE_PATTERNS = [
  /price["']?\s*[:=]\s*["']?(\d+\.?\d*)/i,
  /cost["']?\s*[:=]\s*["']?(\d+\.?\d*)/i,
  /mintPrice["']?\s*[:=]\s*["']?(\d+\.?\d*)/i,
  /publicPrice["']?\s*[:=]\s*["']?(\d+\.?\d*)/i,
  /"price"\s*:\s*(\d+\.?\d*)/i,
  /price:\s*ethers\.utils\.parseEther\(["']([^"']+)["']\)/i
];

const SALT_PATTERNS = [
  /salt["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]+)/i,
  /SALT["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]+)/i
];

const SIG_PATTERNS = [
  /signature["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]{100,})/i,
  /SIGNATURE["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]{100,})/i
];

const PROOF_PATTERNS = [
  /proof["']?\s*[:=]\s*(\[[^\]]+\])/i,
  /merkleProof["']?\s*[:=]\s*(\[[^\]]+\])/i,
  /whitelistProof["']?\s*[:=]\s*(\[[^\]]+\])/i
];

class MintScraper {
  constructor() {
    this.cache = new Map();
  }

  detectPlatform(url) {
    const u = String(url || '').toLowerCase();
    if (u.includes('opensea.io')) return 'opensea';
    if (u.includes('magiceden.io')) return 'magiceden';
    if (u.includes('blur.io')) return 'blur';
    if (u.includes('mint.fun')) return 'mintfun';
    if (u.includes('manifold.xyz')) return 'manifold';
    if (u.includes('zora.co')) return 'zora';
    if (u.includes('premint.xyz')) return 'premint';
    return 'generic';
  }

  async scrape(url, { proxy = null, timeoutMs = 15000 } = {}) {
    if (this.cache.has(url)) return this.cache.get(url);
    emit(`🔍 Scrapeando: ${url}`, 'info');

    const axiosConfig = {
      timeout: timeoutMs,
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache'
      },
      validateStatus: () => true,
      maxRedirects: 5
    };

    if (proxy) {
      try {
        const { HttpsProxyAgent } = require('https-proxy-agent');
        const { SocksProxyAgent } = require('socks-proxy-agent');
        const agent = proxy.startsWith('socks') ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
        axiosConfig.httpAgent = agent;
        axiosConfig.httpsAgent = agent;
        axiosConfig.proxy = false;
      } catch (_) {}
    }

    try {
      const res = await axios.get(url, axiosConfig);
      if (res.status < 200 || res.status >= 400) throw new Error(`HTTP ${res.status}`);
      const html = String(res.data || '');
      if (html.length < 100) throw new Error('Respuesta vacía');
      const params = this.extract(html, url);
      this.cache.set(url, params);
      return params;
    } catch (e) {
      emit(`⚠️ Scraping falló: ${e.message}. Rellena el contrato manualmente.`, 'warn');
      return null;
    }
  }

  extract(html, url) {
    const params = {
      contract: null, price: 0, salt: null, signature: null,
      proof: [], limit: 0, timestamp: 0, method: 'mint',
      abi: [], isActive: null, merkleRoot: null,
      platform: this.detectPlatform(url)
    };

    for (const re of CONTRACT_PATTERNS) {
      const m = html.match(re);
      if (m) { params.contract = m[1]; break; }
    }
    for (const re of PRICE_PATTERNS) {
      const m = html.match(re);
      if (m) { params.price = parseFloat(m[1]); break; }
    }
    for (const re of SALT_PATTERNS) {
      const m = html.match(re);
      if (m) { params.salt = m[1]; break; }
    }
    for (const re of SIG_PATTERNS) {
      const m = html.match(re);
      if (m) { params.signature = m[1]; break; }
    }
    for (const re of PROOF_PATTERNS) {
      const m = html.match(re);
      if (m) {
        try { params.proof = JSON.parse(m[1]); } catch (_) {}
        break;
      }
    }

    const rootMatch = html.match(/merkleRoot["']?\s*[:=]\s*["']?(0x[a-fA-F0-9]{64})/i);
    if (rootMatch) params.merkleRoot = rootMatch[1];

    const limitMatch = html.match(/limit["']?\s*[:=]\s*(\d+)/i);
    if (limitMatch) params.limit = parseInt(limitMatch[1], 10);

    const timeMatch = html.match(/timestamp["']?\s*[:=]\s*(\d+)/i);
    if (timeMatch) params.timestamp = parseInt(timeMatch[1], 10);

    const activeMatch = html.match(/mintActive["']?\s*[:=]\s*(true|false)/i);
    if (activeMatch) params.isActive = activeMatch[1] === 'true';

    const methodMatch =
      html.match(/function\s+(mint\w*)\s*\(/i) ||
      html.match(/["']?(whitelistMint|publicMint|presaleMint|mintAllowlist)["']?/i);
    if (methodMatch) params.method = methodMatch[1];

    // window.__STATE__/__DATA__/etc. (SPAs)
    const winDataMatch = html.match(/window\.__\w+__\s*=\s*(\{[\s\S]*?\});/);
    if (winDataMatch && !params.contract) {
      try {
        const data = JSON.parse(winDataMatch[1]);
        params.contract = params.contract || data.contract || data.nft || data.collection || null;
        if (data.price && !params.price) params.price = parseFloat(data.price);
        if (data.salt && !params.salt) params.salt = data.salt;
        if (data.signature && !params.signature) params.signature = data.signature;
        if (data.proof && !params.proof.length) params.proof = data.proof;
      } catch (_) {}
    }

    return params;
  }
}

module.exports = { MintScraper };
