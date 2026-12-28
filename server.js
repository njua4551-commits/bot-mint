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
const fs = require('fs');
const express = require('express');
const chalk = require('chalk');
const { ethers } = require('ethers');

const { resolveNetwork, listNetworks } = require('./src/net/networks');
const { selectRpc } = require('./src/net/select-rpc');
const { makeHttpProvider, makeWsProvider, withTimeout } = require('./src/net/provider-factory');
const { WalletManager } = require('./src/wallets/manager');
const { ProxyRotator } = require('./src/proxies/rotator');
const { MintScraper } = require('./src/mint/scraper');
const { OpenSeaEnhancedAPI } = require('./src/apis/opensea-enhanced');
const { BackendFetcher } = require('./src/apis/backend-fetcher');
const { MintEngine, validateQuantity } = require('./src/mint/mint-engine');
const { priceLimit, previewWallets } = require('./src/mint/validation');
const { SessionLimit } = require('./src/mint/session-limit');
const sessionLimit = new SessionLimit();
const { discover } = require('./src/mint/discovery');
const { assess, scenario, PaperHistory } = require('./src/mint/paper');
const history = new PaperHistory();
const { emit, addSubscriber, removeSubscriber, broadcast } = require('./src/util/logger');

// ---------------------------------------------------------------------
// Config (config/mint-config.json)
// ---------------------------------------------------------------------
function loadMintConfig() {
  const p = path.join(__dirname, 'config', 'mint-config.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    console.warn(chalk.yellow(`⚠️ No se pudo leer ${p}: ${e.message} — se usan defaults`));
    return {
      backend: { endpoint_detection: 'auto', custom_endpoint: null, headers: {}, retry_attempts: 3, timeout_ms: 5000 },
      whitelist: { check_onchain: true, skip_if_no_wl: true },
      parallel: { max_concurrent: 50, batch_size: 10, delay_between_batches_ms: 100 }
    };
  }
}
const mintConfig = loadMintConfig();

// ---------------------------------------------------------------------
// State (server-side)
// ---------------------------------------------------------------------
const state = {
  networkKey: process.env.DEFAULT_NETWORK || 'monad-testnet',
  connecting: false,
  network: null,           // config
  provider: null,          // JsonRpcProvider
  wsProvider: null,        // WebSocketProvider or null
  wallets: new WalletManager(),
  proxies: new ProxyRotator(),
  scraper: new MintScraper(),
  // FIX v3.1: OpenSea v2 /collections/{slug} es público — lo usamos SIEMPRE.
  // La API key se usa solo para endpoints premium (listings, etc.).
  opensea: new OpenSeaEnhancedAPI(process.env.OPENSEA_API_KEY || null),
  backendFetcher: null,  // se crea en connectNetwork
  engine: null,
  running: false,
  config: mintConfig
};

async function connectNetwork(key, options) {
  const net = resolveNetwork(key, options);
  const rpc = net.defaultRpc;
  if (!rpc) throw new Error(`Sin RPC para ${net.name}`);
  emit(`🌐 Conectando ${net.name}`, 'info');

  let provider, wsProvider, network, route;
  try {
    route = await selectRpc(net, options, makeHttpProvider, withTimeout);
    ({ provider, network } = route);
    wsProvider = makeWsProvider(net.wsRpc, net.chainId);
  } catch {
    provider?.destroy?.();
    throw new Error(`No se pudo confirmar la red ${net.chainId}. Revisá el RPC y el Chain ID`);
  }
  const previous = [state.provider, state.wsProvider];
  state.networkKey = key;
  state.network = { ...net, rpcMs: route.ms, rpcCount: route.count };
  state.provider = provider;
  state.wsProvider = wsProvider;
  // BackendFetcher comparte el ProxyRotator del servidor
  state.backendFetcher = new BackendFetcher({
    proxyRotator: state.proxies,
    config: state.config.backend || {}
  });
  state.engine = new MintEngine({
    networkConfig: net,
    provider,
    wsProvider,
    config: state.config,
    backendFetcher: state.backendFetcher
  });
  state.wallets.rebindProvider(provider);
  for (const old of previous) {
    if (old && old !== provider && old !== wsProvider) {
      try { await old.destroy(); } catch { emit('No se pudo cerrar la conexión anterior', 'warn'); }
    }
  }

  emit(`✅ Conectado a ${net.name} (chainId ${network.chainId})${wsProvider ? ' + WS' : ''}`, 'ok');
  const info = { key, name: net.name, currency: net.currency, chainId: net.chainId, ws: !!wsProvider,
    rpcMs: route.ms, rpcCount: route.count, sessionLimit: sessionLimit.status(net.chainId) };
  broadcast('network', info);
  return info;
}

// ---------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------
const app = express();
const PORT = Number(process.env.PORT || '8787');
const HOST = '127.0.0.1';
const panelToken = require('./panel-access').protectPanel(app, HOST, PORT);
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && state.running && req.path !== '/stop') {
    return res.status(409).json({ ok: false, error: 'Operación en curso' });
  }
  next();
});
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
  const snapshot = { running: state.running, preview: state.activePreview, sessionLimit: sessionLimit.status(state.network?.chainId) };
  res.write(`event: running\ndata: ${JSON.stringify(snapshot)}\n\n`);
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
      rpcMs: state.network.rpcMs, rpcCount: state.network.rpcCount,
      sessionLimit: sessionLimit.status(state.network.chainId),
    } : null
  });
});

app.post('/api/network/connect', async (req, res) => {
  if (state.connecting || state.running || scanning) return res.status(409).json({ ok: false, error: 'Esperá a que termine la operación en curso' });
  state.connecting = true;
  try {
    const { key, rpc, backupRpc, chainId, currency } = req.body || {};
    const info = await connectNetwork(key, { rpc, backupRpc, chainId, currency });
    res.json({ ok: true, ...info });
  } catch (e) {
    emit(`❌ Error conectando: ${e.message}`, 'err');
    res.status(400).json({ ok: false, error: e.message });
  } finally {
    state.connecting = false;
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
// Nunca cambiar de red por un dato recibido de una página externa.
async function ensureNetworkForChain(chainName) {
  if (!chainName) return;
  const target = String(chainName).toLowerCase();
  const alias = { mainnet: 'ethereum', matic: 'polygon' };
  const key = alias[target] || target;
  if (state.networkKey === key) return;
  throw new Error(`La colección indica ${key}; la red conectada es ${state.networkKey}`);
}

const { discover: discoverLink } = require('./src/mint/links');
let linking = false;
app.post('/api/links', async (req, res) => {
  const engine = state.engine;
  if (linking || state.running || state.connecting || !engine || state.networkKey === 'custom' ||
      req.body?.chainId !== state.network?.chainId || state.network.chainId === 10143) {
    return res.status(409).json({ ok:false, error:'Conectá una red predefinida de producción y esperá a que termine la operación.' });
  }
  linking = true;
  try {
    const result = await discoverLink(req.body.url, engine);
    if (engine !== state.engine || result.chainId !== req.body.chainId) throw Error();
    res.json({ok:true,...result});
  } catch (error) {
    const safe = error.name === 'LinkError' ? error.message : 'No se pudo comprobar la red o el contrato.';
    res.status(400).json({ok:false,error:safe});
  } finally { linking = false; }
});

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
      } catch (e) {
        emit(`OpenSea API falló: ${e.message} → cae a scraper`, 'warn');
      }
    }
    if (!params || !params.contract) {
      params = await state.scraper.scrape(url, { proxy: state.proxies.forWallet(0) });
    }
    await ensureNetworkForChain(params?.chain);
    res.json({ ok: !!params, platform, params });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- Discovery and simulation history (no signer or transaction methods)
let scanning = false;
app.post('/api/discovery', async (req, res) => {
  const engine = state.engine;
  if (scanning || state.connecting || !engine || req.body?.chainId !== 10143) {
    return res.status(409).json({ ok: false, error: 'Conectá Monad Testnet y esperá a que termine la consulta' });
  }
  scanning = true;
  try {
    const scan = await discover(engine, req.body.quantity);
    if (engine !== state.engine || state.connecting) throw new Error('La red cambió durante la consulta');
    res.json({ ok: true, ...scan });
  } catch {
    res.status(400).json({ ok: false, error: 'No se pudo verificar el rango de bloques en Monad Testnet' });
  } finally { scanning = false; }
});

app.get('/api/paper', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ ok: true, records: history.list() }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/paper/scenario', (req, res) => {
  try {
    const report = history.list().find(r => r.id === req.body?.id);
    if (!report) throw new Error('Simulación no encontrada');
    const replay = scenario(report, req.body.netSale);
    if (!replay) throw new Error('Falta el importe neto o no se simularon NFT');
    res.json({ ok: true, scenario: replay });
  } catch { res.status(400).json({ ok: false, error: 'Revisá la simulación y el importe neto' }); }
});

function paperResult(input, result) {
  if (!input.preview) return result;
  try {
    const paper = assess(input, result);
    try { history.save(paper); }
    catch { emit('No se pudo guardar la simulación en el historial local', 'warn'); }
    return { ...result, paper };
  } catch {
    emit('No se pudo calcular el informe de la simulación', 'warn');
    return result;
  }
}

// ---- Mint
app.post('/api/mint', async (req, res) => {
  if (state.running) return res.status(409).json({ ok: false, error: 'ya hay un run en curso' });
  if (!state.engine) return res.status(400).json({ ok: false, error: 'red no conectada' });
  const { url, mode = 'monitor', quantity = 1, manual = {}, chainId, preview = true, addresses } = req.body || {};
  let wallets;
  let reserveCost;
  const automatic = mode === 'auto';
  const executionMode = automatic ? 'monitor' : mode;
  try {
    if (state.connecting || chainId !== state.network.chainId) throw new Error('Conectá la red seleccionada primero');
    if (!['auto', 'watch', 'monitor', 'safe', 'race', 'instant', 'mirror', 'informative', 'ultra-fast'].includes(mode) ||
        typeof preview !== 'boolean') throw new Error('Modo inválido');
    if (mode === 'watch' && (!preview || url)) {
      throw new Error('Vigilar solo admite simulaciones por contrato, sin URL');
    }
    if (mode === 'informative' && !preview) throw new Error('El modo informativo no permite envíos');
    validateQuantity(quantity);
    priceLimit(manual.price);
    const budget = priceLimit(manual.budget);
    if (!preview && budget <= 0n) throw new Error('Indicá un presupuesto total positivo con gas');
    if (!preview) reserveCost = sessionLimit.authorize(chainId, manual.sessionLimit ?? manual.budget, budget);
    wallets = addresses === undefined ? state.wallets.wallets
      : previewWallets(addresses, { chainId, preview, url }, state.provider);
    if (!wallets.length) throw new Error('Faltan direcciones para simular o wallets cargadas');
    if (!preview) {
      const selected = req.body.selected;
      if (!Array.isArray(selected) || selected.length !== wallets.length ||
          wallets.some((w, i) => selected[i] !== w.address)) {
        throw new Error('La lista de wallets cambió. Revisala antes de enviar');
      }
    }
    if (chainId === 10143 && url) throw new Error('Para esta prueba usá solo el contrato de Monad Testnet');
    if (state.networkKey === 'custom' && url) throw new Error('En una red personalizada usá la dirección del contrato, sin URL');
    if (!preview && !ethers.isAddress(manual.contract)) throw new Error('Verificá la dirección del contrato antes del envío');
    if (!url && !ethers.isAddress(manual.contract)) throw new Error('Falta una dirección de contrato válida');
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const paperInput = { chainId, currency: state.network.currency, quantity, mode, preview,
    contract: manual.contract, budget: manual.budget };
  state.running = true;
  state.engine.resetStop();
  state.activePreview = preview;
  broadcast('running', { running: true, preview });

  // Responde inmediato — el run se ejecuta en background y stream por SSE.
  res.json({ ok: true, started: true, mode: automatic ? 'auto' : mode });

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
          }
          if (!scraped || !scraped.contract) {
            const s = await state.scraper.scrape(url, { proxy: state.proxies.forWallet(0) });
            if (s && s.contract) scraped = { ...(scraped || {}), ...s };
          }
        } catch (e) {
          throw new Error(`Scraping falló: ${e.message}`);
        }
        if (!ethers.isAddress(scraped?.contract)) throw new Error('No se pudo verificar el contrato de la URL');
        if (manual.contract && ethers.getAddress(manual.contract) !== ethers.getAddress(scraped.contract)) {
          throw new Error('El contrato no coincide con la URL');
        }
        await ensureNetworkForChain(scraped.chain);
      }

      const params = {
        contract: manual.contract || scraped?.contract || null,
        price: manual.price ?? '0',
        budget: manual.budget,
        reserveCost,
        preview,
        testOnly: chainId === 10143 && !url,
        salt: manual.salt || scraped?.salt || null,
        signature: manual.signature || scraped?.signature || null,
        proof: (manual.proof && manual.proof.length)
          ? (Array.isArray(manual.proof) ? manual.proof : String(manual.proof).split(',').map(s => s.trim()).filter(Boolean))
          : (scraped?.proof || []),
        limit: manual.limit ? parseInt(manual.limit, 10) : (scraped?.limit || 0),
        timestamp: manual.timestamp ? parseInt(manual.timestamp, 10) : (scraped?.timestamp || 0),
        // v3.2: URL de la página del mint para que BackendFetcher haga
        // ingeniería inversa del backend interno (si el usuario la pasó).
        mintPageUrl: url || null
      };

      if (!params.contract) {
        emit('❌ Falta el contrato (ni scraper ni manual lo tienen)', 'err');
        broadcast('run-complete', { success: false, error: 'no contract' });
        return;
      }
      emit(`${automatic ? '🤖 AUTOPILOT' : '📋'} Contract: ${params.contract} · price=${params.price}`, 'info');

      paperInput.contract = params.contract;
      const result = mode === 'mirror'
        ? await state.engine.runMirrorMint({ ...params, contractAddress: params.contract, wallets, quantity })
        : await state.engine.runWithMonitoring({ params, wallets, quantity, mode: executionMode });
      broadcast('run-complete', paperResult(paperInput, result));
    } catch (e) {
      emit(`❌ Run falló: ${e.message}`, 'err');
      broadcast('run-complete', paperResult(paperInput, { success: false, error: e.message }));
    } finally {
      state.running = false;
      broadcast('running', { running: false, sessionLimit: sessionLimit.status(chainId) });
    }
  })();
});

app.post('/api/stop', (req, res) => {
  if (state.running) state.engine.stop();
  emit('Deteniendo nuevos envíos…', 'warn');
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
    opensea: !!state.opensea,
    backendFetcher: state.backendFetcher ? state.backendFetcher.cacheStats() : null,
    config: {
      whitelist: state.config.whitelist,
      parallel: state.config.parallel,
      gas: state.config.gas
    }
  });
});

// ---- Config (leer/actualizar en caliente)
app.get('/api/config', (req, res) => {
  res.json({ ok: true, config: state.config });
});

app.post('/api/config', (req, res) => {
  const patch = req.body || {};
  // Merge superficial por sección
  for (const section of ['backend', 'whitelist', 'parallel', 'gas']) {
    if (patch[section] && typeof patch[section] === 'object') {
      state.config[section] = { ...(state.config[section] || {}), ...patch[section] };
    }
  }
  // Reinyectar en engine y backendFetcher
  if (state.engine) {
    state.engine.config = { ...state.engine.config, ...state.config };
  }
  if (state.backendFetcher) {
    state.backendFetcher.cfg = { ...state.backendFetcher.cfg, ...(state.config.backend || {}) };
  }
  emit('🛠️ Config actualizada en caliente', 'info');
  res.json({ ok: true, config: state.config });
});

// ---- Whitelist manual check (útil para debug antes de mintear)
app.post('/api/whitelist/check', async (req, res) => {
  try {
    if (!state.engine || !state.provider) return res.status(400).json({ ok: false, error: 'red no conectada' });
    const { contract, proof, quantity = 1 } = req.body || {};
    try { validateQuantity(quantity); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    if (!contract) return res.status(400).json({ ok: false, error: 'falta contract' });
    if (state.wallets.count() === 0) return res.status(400).json({ ok: false, error: 'sin wallets' });
    const { engine, provider } = state;
    const wallets = [...state.wallets.wallets];
    if (proof?.length && wallets.length > 1) {
      return res.status(400).json({ ok: false, error: 'Una prueba manual requiere una sola wallet' });
    }
    const testOnly = (await engine.verifyProviderNetwork()) === 10143;
    const target = await engine.validateContractAddress(contract, testOnly);
    const c = new ethers.Contract(target, require('./src/mint/mint-engine').DEFAULT_MINT_ABI, provider);
    await engine.verifyCollection(c);
    const checks = await engine.readBatch(wallets, w =>
      engine.checkEligibility(c, w.address, { proof: proof ?? [], testOnly }, quantity), true);
    const rows = checks.map((entry, i) => ({
      address: wallets[i].address,
      ...(entry.status === 'fulfilled' ? entry.value : { hasWL: false,
        code: entry.reason?.accessCode || 'UNVERIFIED',
        reason: entry.reason?.accessCode ? entry.reason.message : 'No se pudo comprobar el acceso o cupo' })
    }));
    res.json({ ok: true, results: rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- Backend fetcher (endpoint detection manual)
app.post('/api/backend/detect', async (req, res) => {
  try {
    if (!state.backendFetcher) return res.status(400).json({ ok: false, error: 'backend fetcher no inicializado' });
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, error: 'falta url' });
    const endpoint = await state.backendFetcher.detectEndpoint(url);
    res.json({ ok: true, endpoint });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/backend/fetch-wallet', async (req, res) => {
  try {
    if (!state.backendFetcher) return res.status(400).json({ ok: false, error: 'backend fetcher no inicializado' });
    const { url, wallet } = req.body || {};
    if (!url || !wallet) return res.status(400).json({ ok: false, error: 'faltan url y wallet' });
    const endpoint = await state.backendFetcher.detectEndpoint(url);
    const data = await state.backendFetcher.fetchForWallet(wallet, endpoint);
    res.json({ ok: true, endpoint, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Root → panel index
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'panel', 'index.html')));

// ---------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------

(async function boot() {
  console.log(chalk.cyan(`
╔═══════════════════════════════════════════════════════════════╗
║      ⚡  SNIPER  ULTRA  FUSION  v3.2  ⚡                      ║
║      Backend Node.js + Panel Web + Mint Paralelo Masivo      ║
║      + BackendFetcher · WL on-chain · Gas RACE/SAFE          ║
║      Monitor · Ultra-Fast · Instant · Mirror por eventos     ║
╚═══════════════════════════════════════════════════════════════╝
`));

  try {
    await connectNetwork(state.networkKey);
  } catch (e) {
    emit(`⚠️ Conexión inicial falló (${e.message}). El panel sigue disponible.`, 'warn');
  }

  app.listen(PORT, HOST, () => {
    if (!process.env.PANEL_TOKEN) console.log(`Token temporal del panel (privado): ${panelToken}`);
    console.log(chalk.green(`\n🚀 Panel:  http://${HOST}:${PORT}`));
    console.log(chalk.green(`🚀 API:    http://${HOST}:${PORT}/api/status\n`));
    console.log(chalk.gray('   Abrí la URL del panel en tu navegador para operar.\n'));
  });
})();

process.on('SIGINT', () => {
  console.log(chalk.yellow('\n⏹ SIGINT — apagando...'));
  process.exit(0);
});
