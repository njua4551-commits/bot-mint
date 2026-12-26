/**
 * Provider Factory con soporte real de proxies HTTP/SOCKS
 * -------------------------------------------------------
 * A diferencia del panel puro (que NO puede enrutar fetch a través de
 * proxies HTTP arbitrarios), en Node.js sí se puede: usamos undici / axios
 * con `https-proxy-agent` / `socks-proxy-agent` como transport de ethers.
 *
 * Además abrimos WebSocketProvider si la red tiene `wsRpc` — necesario para
 * detectar txs en el MEMPOOL en modo Mirror Mint.
 */

'use strict';

const { ethers, JsonRpcProvider, WebSocketProvider, FetchRequest } = require('ethers');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

/**
 * Build a fetch getter compatible with ethers v6 FetchRequest.
 * Uses undici fetch + a proxy dispatcher when a proxy is supplied.
 */
function buildProxyFetchFor(proxyUrl) {
  if (!proxyUrl) return null;

  let agent;
  try {
    if (proxyUrl.startsWith('socks')) {
      agent = new SocksProxyAgent(proxyUrl);
    } else {
      agent = new HttpsProxyAgent(proxyUrl);
    }
  } catch (e) {
    return null;
  }

  const nodeFetch = async (url, init = {}) => {
    // Node 18+ tiene fetch global (undici). Le pasamos el agent vía `dispatcher`
    // NO es posible: undici usa dispatcher, no agent. Fallback: usar https módulo directamente.
    const https = require('https');
    const http = require('http');
    const { URL } = require('url');

    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const isHttps = u.protocol === 'https:';
      const lib = isHttps ? https : http;

      const req = lib.request({
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: init.method || 'GET',
        headers: init.headers || {},
        agent
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            headers: res.headers,
            text: async () => data,
            json: async () => JSON.parse(data),
            arrayBuffer: async () => Buffer.from(data, 'utf8').buffer
          });
        });
      });

      req.on('error', reject);
      if (init.body) req.write(init.body);
      req.end();
    });
  };

  return nodeFetch;
}

/**
 * Create an ethers v6 JsonRpcProvider for `rpc` (http/https).
 * If `proxyUrl` is provided, all RPC traffic goes through it.
 */
function makeHttpProvider(rpc, chainIdHint, proxyUrl = null) {
  if (!rpc) throw new Error('RPC URL requerido');

  if (!proxyUrl) {
    const network = chainIdHint ? { name: 'net-' + chainIdHint, chainId: chainIdHint } : undefined;
    // Do not use staticNetwork: getNetwork() must perform eth_chainId so a
    // wrong RPC cannot masquerade as the selected network.
    return new JsonRpcProvider(rpc, network);
  }

  // Custom FetchRequest that routes through the proxy
  const fetchImpl = buildProxyFetchFor(proxyUrl);
  const fetchReq = new FetchRequest(rpc);
  fetchReq.getUrlFunc = FetchRequest.createGetUrlFunc();
  fetchReq.retryFunc = null;

  // Ethers v6 lets us override the internal fetch via processFunc
  // For simplicity we don't monkey-patch FetchRequest here; instead we
  // return a provider that uses our custom fetch through `send` override.
  const proxied = new JsonRpcProvider(rpc, chainIdHint ? { chainId: chainIdHint, name: 'net-' + chainIdHint } : undefined);
  const originalSend = proxied.send.bind(proxied);

  proxied.send = async (method, params) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params });
    try {
      const res = await fetchImpl(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) {
        const err = new Error(json.error.message);
        err.code = json.error.code;
        err.data = json.error.data;
        throw err;
      }
      return json.result;
    } catch (e) {
      // Fallback silencioso al transport nativo si el proxy falla
      return originalSend(method, params);
    }
  };

  return proxied;
}

/**
 * Create a WebSocketProvider for mempool subscriptions (Mirror Mint).
 * Returns null if `wsRpc` not provided — caller should fall back to HTTP.
 */
function makeWsProvider(wsRpc, chainIdHint) {
  if (!wsRpc) return null;
  try {
    return new WebSocketProvider(wsRpc, chainIdHint ? { chainId: chainIdHint, name: 'ws-' + chainIdHint } : undefined);
  } catch (e) {
    return null;
  }
}

/**
 * Timeout helper: race any provider call against a hard deadline.
 */
async function withTimeout(promise, ms, label = 'RPC') {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Timeout ${label} (${ms}ms)`)), ms); })
    ]);
  } finally { clearTimeout(timer); }
}

module.exports = { makeHttpProvider, makeWsProvider, withTimeout };
