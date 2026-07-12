#!/usr/bin/env node

/**
 * SNIPER ULTRA FUSION v3.0 — SERVER
 * =================================
 * Servidor Express que:
 *   1) Sirve el panel visual estático (panel/)
 *   2) Expone una REST API para: red, wallets, proxies, mint, mirror, monitor
 *   3) Emite logs y eventos EN VIVO al panel vía SSE (/api/stream)
 *
 * El servidor es el único componente que habla con la blockchain:
 * el panel manda comandos y recibe eventos, pero NO firma nada
 * (las private keys viajan solo cuando el usuario las carga y viven
 * en memoria — jamás se persisten en disco desde el servidor).
 */

'use strict';

require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const chalk = require('chalk');
const { ethers } = require('ethers');

const { getNetwork, listNetworks } = require('./src/net/networks');
const { makeHttpProvider, makeWsProvider, withTimeout } = require('./src/net/provider-factory');
const { WalletManager } = require('./src/wallets/manager');
const { ProxyRotator } = require('./src/proxies/rotator');
const { MintScraper } = require('./src/mint/scraper');
const { OpenSeaEnhancedAPI } = require('./src/apis/opensea-enhanced');
const { MintEngine } = require('./src/mint/mint-engine');
const { emit, addSubscriber, removeSubscriber, broadcast } = require('./src/util/logger');

// ---------------------------------------------------------------------
// State (server-side)
// ---------------------------------------------------------------------
const state = {
  networkKey: process.env.DEFAULT_NETWORK || 'monad',
  network: null,           // config
  provider: null,          // JsonRpcProvider
  wsProvider: null,        // WebSocketProvider or null
  wallets: new WalletManager(),
  proxies: new ProxyRotator(),
  scraper: new MintScraper(),
  // FIX v3.1: OpenSea v2 /collections/{slug} es público — lo usamos SIEMPRE.
  // La API key se usa solo para endpoints premium (listings, etc.).
  opensea: new OpenSeaEnhancedAPI(process.env.OPENSEA_API_KEY || null),
  engine: null,
  running: false
};

async function connectNetwork(key, customRpc = null) {
  const net = getNetwork(key);
  if (!net) throw new Error(`Red desconocida: ${key}`);
  const rpc = customRpc || net.defaultRpc;
  if (!rpc) throw new Error(`Sin RPC para ${net.name}`);
  emit(`🌐 Conectando ${net.name} → ${rpc}`, 'info');

  const provider = makeHttpProvider(rpc, net.chainId || undefined);
  const network = await withTimeout(provider.getNetwork(), 8000, `getNetwork ${net.name}`);
  const wsProvider = makeWsProvider(net.wsRpc, net.chainId || undefined);

  state.networkKey = key;
  state.network = { ...net, rpc };
  state.provider = provider;
  state.wsProvider = wsProvider;
  state.engine = new MintEngine({ networkConfig: net, provider, wsProvider });
  state.wallets.rebindProvider(provider);

  emit(`✅ Conectado a ${net.name} (chainId ${network.chainId})${wsProvider ? ' + WS' : ''}`, 'ok');
  broadcast('network', { key, name: net.name, chainId: Number(network.chainId), rpc, ws: !!wsProvider });
  return { key, name: net.name, chainId: Number(network.chainId), rpc, ws: !!wsProvider };
}

// ---------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------
const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'panel')));

// SSE stream for live logs / events
app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  addSubscriber(res);
  req.on('close', () => removeSubscriber(res));
});

// ---- Networks
app.get('/api/networks', (req, res) => {
  res.json({
    networks: listNetworks(),
    current: state.network ? {
      key: state.networkKey,
      name: state.network.name,
      chainId: state.network.chainId,
      currency: state.network.currency,
      rpc: state.network.rpc
    } : null
  });
});

app.post('/api/network/connect', async (req, res) => {
  try {
    const { key, rpc } = req.body || {};
    const info = await connectNetwork(key, rpc);
    res.json({ ok: true, ...info });
  } catch (e) {
    emit(`❌ Error conectando: ${e.message}`, 'err');
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ---- Wallets
app.get('/api/wallets', (req, res) => {
  res.json({ count: state.wallets.count(), wallets: state.wallets.publicList() });
});

app.post('/api/wallets/load', (req, res) => {
  const { keys } = req.body || {};
  if (!Array.isArray(keys)) return res.status(400).json({ ok: false, error: 'keys must be array' });
  const r = state.wallets.loadFromKeys(keys, state.provider);
  emit(`📱 Wallets: +${r.added} nuevas, ${r.skipped} duplicadas, ${r.invalid} inválidas`, 'info');
  broadcast('wallets', { count: state.wallets.count() });
  res.json({ ok: true, ...r, total: state.wallets.count() });
});

app.post('/api/wallets/clear', (req, res) => {
  state.wallets.clear();
  emit('🗑️ Wallets vaciadas del servidor', 'warn');
  broadcast('wallets', { count: 0 });
  res.json({ ok: true });
});

app.post('/api/wallets/remove', (req, res) => {
  const removed = state.wallets.remove(req.body?.address);
  broadcast('wallets', { count: state.wallets.count() });
  res.json({ ok: true, removed });
});

app.get('/api/wallets/balances', async (req, res) => {
  if (!state.provider) return res.status(400).json({ ok: false, error: 'sin red conectada' });
  const balances = await state.wallets.checkBalances(state.provider);
  res.json({ ok: true, balances });
});

// ---- Proxies
app.get('/api/proxies', (req, res) => {
  res.json(state.proxies.toJSON());
});

app.post('/api/proxies/load', (req, res) => {
  const { proxies } = req.body || {};
  if (!Array.isArray(proxies)) return res.status(400).json({ ok: false, error: 'proxies must be array' });
  const before = state.proxies.size();
  proxies.forEach(p => state.proxies.add(p));
  const added = state.proxies.size() - before;
  emit(`🌐 Proxies: +${added} (total ${state.proxies.size()})`, 'info');
  broadcast('proxies', state.proxies.toJSON());
  res.json({ ok: true, added, total: state.proxies.size() });
});

app.post('/api/proxies/clear', (req, res) => {
  state.proxies.clear();
  broadcast('proxies', state.proxies.toJSON());
  res.json({ ok: true });
});

// ---- Scrape / Params
// Auto-reconexión a la red correcta cuando OpenSea devuelve un `chain`
// distinto al actualmente conectado (ej: usuario en Monad, mint en Robinhood).
async function ensureNetworkForChain(chainName) {
  if (!chainName) return;
  const target = String(chainName).toLowerCase();
  const alias = { mainnet: 'ethereum', matic: 'polygon' };
  const key = alias[target] || target;
  if (state.networkKey === key) return;
  const net = getNetwork(key);
  if (!net) {
    emit(`⚠️ OpenSea devolvió chain='${chainName}' pero no está en networks.js`, 'warn');
    return;
  }
  emit(`🔄 Auto-reconectando a ${net.name} (chain devuelto por OpenSea)`, 'info');
  await connectNetwork(key);
}

app.post('/api/scrape', async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, error: 'falta url' });
    const platform = state.scraper.detectPlatform(url);
    let params = null;

    if (platform === 'opensea' && state.opensea) {
      try {
        const taker = state.wallets.count() > 0 ? state.wallets.publicList()[0].address : '0x0000000000000000000000000000000000000000';
        params = await state.opensea.fetchMintParams(taker, url);
        if (params && params.chain) await ensureNetworkForChain(params.chain);
      } catch (e) {
        emit(`OpenSea API falló: ${e.message} → cae a scraper`, 'warn');
      }
    }
    if (!params || !params.contract) {
      params = await state.scraper.scrape(url, { proxy: state.proxies.forWallet(0) });
    }
    res.json({ ok: !!params, platform, params });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- Mint
app.post('/api/mint', async (req, res) => {
  if (state.running) return res.status(409).json({ ok: false, error: 'ya hay un run en curso' });
  if (!state.engine) return res.status(400).json({ ok: false, error: 'red no conectada' });
  if (state.wallets.count() === 0) return res.status(400).json({ ok: false, error: 'sin wallets' });

  const { url, mode = 'monitor', quantity = 1, manual = {} } = req.body || {};
  state.running = true;

  // Responde inmediato — el run se ejecuta en background y stream por SSE.
  res.json({ ok: true, started: true, mode });

  (async () => {
    try {
      // 1) Obtener params: OpenSea API v2 (público) + scraper + overrides manuales
      let scraped = null;
      if (url) {
        try {
          const platform = state.scraper.detectPlatform(url);
          if (platform === 'opensea' && state.opensea) {
            const taker = state.wallets.count() > 0 ? state.wallets.publicList()[0].address : '0x0000000000000000000000000000000000000000';
            scraped = await state.opensea.fetchMintParams(taker, url);
            if (scraped && scraped.chain) {
              // Auto-reconectar a la red correcta si es distinta
              await ensureNetworkForChain(scraped.chain);
            }
          }
          if (!scraped || !scraped.contract) {
            const s = await state.scraper.scrape(url, { proxy: state.proxies.forWallet(0) });
            if (s && s.contract) scraped = { ...(scraped || {}), ...s };
          }
        } catch (e) {
          emit(`Scraping falló: ${e.message}`, 'warn');
        }
      }

      const params = {
        contract: manual.contract || scraped?.contract || null,
        price: (manual.price !== undefined && manual.price !== '') ? parseFloat(manual.price) : (scraped?.price || 0),
        salt: manual.salt || scraped?.salt || null,
        signature: manual.signature || scraped?.signature || null,
        proof: (manual.proof && manual.proof.length)
          ? (Array.isArray(manual.proof) ? manual.proof : String(manual.proof).split(',').map(s => s.trim()).filter(Boolean))
          : (scraped?.proof || []),
        limit: manual.limit ? parseInt(manual.limit, 10) : (scraped?.limit || 0),
        timestamp: manual.timestamp ? parseInt(manual.timestamp, 10) : (scraped?.timestamp || 0)
      };

      if (!params.contract) {
        emit('❌ Falta el contrato (ni scraper ni manual lo tienen)', 'err');
        broadcast('run-complete', { success: false, error: 'no contract' });
        return;
      }
      emit(`📋 Contract: ${params.contract} · price=${params.price}`, 'info');

      const wallets = state.wallets.wallets; // internal list w/ .wallet

      if (mode === 'mirror') {
        const r = await state.engine.runMirrorMint({
          contractAddress: params.contract,
          wallets,
          quantity: parseInt(quantity, 10) || 1
        });
        broadcast('run-complete', r);
      } else {
        await state.engine.runWithMonitoring({
          params,
          wallets,
          quantity: parseInt(quantity, 10) || 1,
          mode
        });
      }
    } catch (e) {
      emit(`❌ Run falló: ${e.message}`, 'err');
      broadcast('run-complete', { success: false, error: e.message });
    } finally {
      state.running = false;
      broadcast('running', { running: false });
    }
  })();
});

app.post('/api/stop', (req, res) => {
  if (state.engine) state.engine.stop();
  state.running = false;
  emit('⏹ Detenido por usuario', 'warn');
  broadcast('running', { running: false });
  res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  res.json({
    running: state.running,
    network: state.network ? {
      key: state.networkKey,
      name: state.network.name,
      chainId: state.network.chainId,
      currency: state.network.currency,
      ws: !!state.wsProvider
    } : null,
    wallets: state.wallets.count(),
    proxies: state.proxies.toJSON(),
    opensea: !!state.opensea
  });
});

// Root → panel index
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'panel', 'index.html')));

// ---------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1';

(async function boot() {
  console.log(chalk.cyan(`
╔═══════════════════════════════════════════════════════════════╗
║      ⚡  SNIPER  ULTRA  FUSION  v3.0  ⚡                      ║
║      Backend Node.js + Panel Web + Mint Paralelo Masivo      ║
║      Monitor · Ultra-Fast · Instant · Mirror Mint (mempool)  ║
╚═══════════════════════════════════════════════════════════════╝
`));

  try {
    await connectNetwork(state.networkKey);
  } catch (e) {
    emit(`⚠️ Conexión inicial falló (${e.message}). El panel sigue disponible.`, 'warn');
  }

  app.listen(PORT, HOST, () => {
    console.log(chalk.green(`\n🚀 Panel:  http://${HOST}:${PORT}`));
    console.log(chalk.green(`🚀 API:    http://${HOST}:${PORT}/api/status\n`));
    console.log(chalk.gray('   Abrí la URL del panel en tu navegador para operar.\n'));
  });
})();

process.on('SIGINT', () => {
  console.log(chalk.yellow('\n⏹ SIGINT — apagando...'));
  process.exit(0);
});
