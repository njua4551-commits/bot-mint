/* ============================================================
   SNIPER ULTRA FUSION v3.0 — panel/app.js
   ============================================================
   Panel visual que se conecta al backend Node.js del server.js.

   • REST API para comandos (network, wallets, proxies, scrape, mint, stop)
   • SSE (Server-Sent Events) para logs y eventos EN VIVO
   • Cifrado local AES-GCM + PBKDF2 (150k iter) para wallets en localStorage
     (las claves NUNCA salen del navegador cifradas — el server las tiene
     solo en memoria mientras la sesión está viva)
   ============================================================ */

'use strict';

const STORAGE_KEY = 'sniper.fusion.wallets.enc.v1';
const SETTINGS_KEY = 'sniper.fusion.settings.v1';

// ---------- DOM helpers ----------
const $ = (id) => document.getElementById(id);
const terminalEl = $('terminal');

function ts() { return new Date().toLocaleTimeString(); }

function log(msg, cls = 'plain') {
  const line = document.createElement('div');
  line.className = 'ln ln-' + cls;
  line.innerHTML = `<span class="ln-time">[${ts()}]</span> ${escapeHtml(msg)}`;
  terminalEl.appendChild(line);
  terminalEl.scrollTop = terminalEl.scrollHeight;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function short(a) { return a ? `${a.slice(0, 6)}...${a.slice(-4)}` : '—'; }

function setMode(text, live) {
  const el = $('modeIndicator');
  el.textContent = text;
  el.className = 'pill ' + (live ? 'pill-live' : 'pill-dim');
}

function playSound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = 880; g.gain.value = 0.08;
    o.start(); setTimeout(() => { o.stop(); ctx.close(); }, 180);
  } catch (_) {}
}

// ---------- API client ----------
let panelAuth;
const api = {
  async get(path) {
    const r = await fetch(path, {headers:{Authorization:panelAuth}});
    return r.json();
  },
  async post(path, body = {}) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization:panelAuth },
      body: JSON.stringify(body)
    });
    return r.json();
  }
};

// ---------- State ----------
const state = {
  networks: [],
  currentNetwork: null,
  wallets: [],          // [{index, address}]
  proxies: { count: 0, live: 0, dead: 0 },
  mode: 'monitor',
  running: false
};

const MODES = [
  { id: 'monitor',     title: '👁️ MONITOR',       desc: 'Espera hasta que el mint abra, luego ejecuta.' },
  { id: 'informative', title: '📋 INFORMATIVO',   desc: 'Muestra info + balances + pide confirmación.' },
  { id: 'ultra-fast',  title: '⚡ ULTRA-FAST',    desc: 'Simula + mintea paralelo hasta 15 wallets.' },
  { id: 'instant',     title: '🔥 INSTANT',       desc: 'Gas boost 2x/2.5x, paralelo masivo, sin confirmación.' },
  { id: 'mirror',      title: '🧬 MIRROR MINT',   desc: 'Escucha primer mint (mempool) y replica calldata.' }
];

// ---------- Render ----------
function renderNetworks() {
  const grid = $('networkGrid');
  grid.innerHTML = '';
  state.networks.forEach(n => {
    const card = document.createElement('div');
    card.className = 'net-card' + (state.currentNetwork?.key === n.key ? ' active' : '');
    card.style.setProperty('--dot-color', n.dot);
    card.innerHTML = `
      <div>
        <div class="net-name">${n.name}</div>
        <div class="net-meta">chainId ${n.chainId}</div>
      </div>
      <div class="net-dot"></div>
    `;
    card.addEventListener('click', () => {
      state.currentNetwork = { ...state.currentNetwork, key: n.key };
      document.querySelectorAll('.net-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
    });
    grid.appendChild(card);
  });
}

function renderModes() {
  const grid = $('modeGrid');
  grid.innerHTML = '';
  MODES.forEach(m => {
    const card = document.createElement('div');
    card.className = 'mode-card' + (state.mode === m.id ? ' active' : '');
    card.innerHTML = `
      <div class="mode-title">${m.title}</div>
      <div class="mode-desc">${m.desc}</div>
    `;
    card.addEventListener('click', () => {
      state.mode = m.id;
      document.querySelectorAll('.mode-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
    });
    grid.appendChild(card);
  });
}

function renderWallets(balances = null) {
  const box = $('walletList');
  box.innerHTML = '';
  state.wallets.forEach((w, i) => {
    const row = document.createElement('div');
    row.className = 'wallet-row';
    const bal = balances ? balances[i] : null;
    row.innerHTML = `
      <span class="wallet-addr">#${i + 1} ${short(w.address)}</span>
      <span class="wallet-right">
        <span class="wallet-balance ${bal ? (bal.ok ? 'ok' : 'low') : ''}">
          ${bal ? bal.balance : '—'}
        </span>
        <button class="wallet-remove" data-address="${w.address}" title="Eliminar">✕</button>
      </span>
    `;
    box.appendChild(row);
  });
  box.querySelectorAll('.wallet-remove').forEach(b => {
    b.addEventListener('click', () => removeWallet(b.dataset.address));
  });
  $('walletCount').textContent = state.wallets.length;
  $('walletCountPill').textContent = `${state.wallets.length} wallets`;
}

function updateProxyPill() {
  $('proxyCount').textContent = state.proxies.count;
  $('proxyCountPill').textContent = `${state.proxies.count} proxies${state.proxies.dead ? ` (${state.proxies.dead} muertos)` : ''}`;
}

function setStatus(txt, on) {
  $('statusText').textContent = txt;
  $('statusDot').classList.toggle('on', !!on);
}

// ---------- SSE (live logs) ----------
async function connectStream() {
  let result;
  try { result = await api.post('/api/stream-ticket'); }
  catch { return setTimeout(connectStream, 3000); }
  if (!result.ticket) return setStatus('Recargá para autenticar el panel', false);
  const es = new EventSource('/api/stream?ticket=' + encodeURIComponent(result.ticket));
  es.addEventListener('log', (e) => {
    try {
      const { msg, level } = JSON.parse(e.data);
      log(msg, level);
    } catch (_) {}
  });
  es.addEventListener('network', (e) => {
    try {
      const n = JSON.parse(e.data);
      state.currentNetwork = n;
      setStatus(`${n.name} · chainId ${n.chainId}${n.ws ? ' + WS' : ''}`, true);
      $('chainIdPill').textContent = 'chainId ' + n.chainId;
      $('networkStatus').textContent = `✓ ${n.name} — ${n.rpc}`;
    } catch (_) {}
  });
  es.addEventListener('wallets', (e) => {
    // el server notifica cambios; refrescamos la lista pública
    api.get('/api/wallets').then(({ wallets }) => {
      state.wallets = wallets || [];
      renderWallets();
    });
  });
  es.addEventListener('proxies', (e) => {
    try { state.proxies = JSON.parse(e.data); updateProxyPill(); } catch (_) {}
  });
  es.addEventListener('monitor', (e) => {
    try {
      const { count, available } = JSON.parse(e.data);
      setMode(`MONITOR #${count}${available ? ' · ✅' : ''}`, true);
    } catch (_) {}
  });
  es.addEventListener('run-complete', (e) => {
    try {
      const r = JSON.parse(e.data);
      state.running = false;
      $('btnStart').disabled = false;
      $('btnStop').disabled = true;
      setMode(r.success ? 'completado ✓' : 'terminado', false);
      if (r.success) {
        playSound();
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('✅ Mint completado', { body: `${r.results?.length || 0} wallets exitosas` });
        }
      }
    } catch (_) {}
  });
  es.addEventListener('running', (e) => {
    try {
      const { running } = JSON.parse(e.data);
      state.running = running;
      $('btnStart').disabled = running;
      $('btnStop').disabled = !running;
    } catch (_) {}
  });
  es.onerror = () => {
    setStatus('SSE desconectado — recargando en 3s', false);
    setTimeout(() => es.close(), 500);
    setTimeout(connectStream, 3000);
  };
  es.addEventListener('hello', () => {
    log('🔗 Stream en vivo conectado', 'dim');
  });
}

// ---------- Actions ----------
async function connectNetwork() {
  const key = state.currentNetwork?.key;
  if (!key) return log('Selecciona una red primero', 'warn');
  const rpc = $('rpcInput').value.trim() || undefined;
  $('networkStatus').textContent = `Conectando a ${key}...`;
  const r = await api.post('/api/network/connect', { key, rpc });
  if (!r.ok) {
    log('❌ Error conectando: ' + r.error, 'err');
    $('networkStatus').textContent = '❌ ' + r.error;
    setStatus('error', false);
  } else {
    saveSettings();
  }
}

async function loadProxies() {
  const raw = $('proxyList').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (raw.length === 0) return log('Pega proxies primero', 'warn');
  const r = await api.post('/api/proxies/load', { proxies: raw });
  if (r.ok) {
    state.proxies = { count: r.total, live: r.total, dead: 0 };
    updateProxyPill();
    $('proxyList').value = '';
  }
}

async function clearProxies() {
  await api.post('/api/proxies/clear', {});
  state.proxies = { count: 0, live: 0, dead: 0 };
  updateProxyPill();
}

async function loadWallets() {
  const raw = $('privateKeys').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (raw.length === 0) return log('Pega private keys primero', 'warn');
  const r = await api.post('/api/wallets/load', { keys: raw });
  if (r.ok) {
    $('privateKeys').value = '';
    const { wallets } = await api.get('/api/wallets');
    state.wallets = wallets || [];
    renderWallets();
    if (r.added > 0 && confirm(`¿Guardar ${r.added} wallet(s) cifradas en tu navegador?`)) {
      await saveEncryptedToStorage(raw);
    }
  }
}

async function removeWallet(address) {
  await api.post('/api/wallets/remove', { address });
  const { wallets } = await api.get('/api/wallets');
  state.wallets = wallets || [];
  renderWallets();
}

async function clearWallets() {
  if (!confirm(`¿Vaciar ${state.wallets.length} wallets del servidor?`)) return;
  await api.post('/api/wallets/clear', {});
  state.wallets = [];
  renderWallets();
}

async function checkBalances() {
  if (state.wallets.length === 0) return log('Sin wallets cargadas', 'warn');
  log('💰 Verificando balances...', 'info');
  const r = await api.get('/api/wallets/balances');
  if (r.ok) {
    renderWallets(r.balances);
    const total = r.balances.reduce((s, b) => s + parseFloat(b.balance || 0), 0);
    log(`💵 Total: ${total.toFixed(6)} ${state.currentNetwork?.currency || ''}`, 'ok');
  }
}

async function scrapeUrl() {
  const url = $('launchpadUrl').value.trim();
  if (!url) return log('Ingresa una URL primero', 'warn');
  log(`🔍 Analizando ${url}...`, 'info');
  const r = await api.post('/api/scrape', { url });
  if (r.ok && r.params) {
    log(`✓ Plataforma: ${r.platform} · contract: ${r.params.contract || 'no detectado'}`, 'ok');
    if (r.params.contract) $('manualContract').value = r.params.contract;
    if (r.params.price) $('manualPrice').value = r.params.price;
    if (r.params.salt) $('manualSalt').value = r.params.salt;
    if (r.params.signature) $('manualSignature').value = r.params.signature;
    if (r.params.proof?.length) $('manualProof').value = r.params.proof.join(', ');
    if (r.params.limit) $('manualLimit').value = r.params.limit;
    if (r.params.timestamp) $('manualTimestamp').value = r.params.timestamp;
  } else {
    log('⚠️ No se pudo extraer info. Rellena el contrato manualmente.', 'warn');
  }
}

async function startMint() {
  if (state.running) return;
  if (!state.currentNetwork) return log('Conecta una red primero', 'err');
  if (state.wallets.length === 0) return log('Carga wallets primero', 'err');

  const url = $('launchpadUrl').value.trim();
  const manual = {
    contract: $('manualContract').value.trim() || null,
    price: $('manualPrice').value.trim() || null,
    salt: $('manualSalt').value.trim() || null,
    signature: $('manualSignature').value.trim() || null,
    proof: $('manualProof').value.trim() || null,
    limit: $('manualLimit').value.trim() || null,
    timestamp: $('manualTimestamp').value.trim() || null
  };

  if (state.mode !== 'mirror' && !url && !manual.contract) {
    return log('Necesitas URL o contrato manual', 'err');
  }
  if (state.mode === 'mirror' && !manual.contract) {
    return log('Mirror Mint necesita el contrato en el campo "Contrato NFT"', 'err');
  }

  const quantity = Math.max(1, Math.min(100, parseInt($('quantity').value || '1', 10)));
  saveSettings();

  const r = await api.post('/api/mint', { url, mode: state.mode, quantity, manual });
  if (r.ok) {
    state.running = true;
    $('btnStart').disabled = true;
    $('btnStop').disabled = false;
    setMode(state.mode.toUpperCase(), true);
    log(`▶ INICIADO en modo ${state.mode.toUpperCase()}`, 'ok');
  } else {
    log('❌ ' + (r.error || 'no se pudo iniciar'), 'err');
  }
}

async function stopMint() {
  await api.post('/api/stop', {});
  log('⏹ Deteniendo...', 'warn');
}

// ---------- localStorage encryption (AES-GCM + PBKDF2) ----------
async function deriveKey(passphrase, salt) {
  const enc = new TextEncoder();
  const km = await crypto.subtle.importKey('raw', enc.encode(passphrase), { name: 'PBKDF2' }, false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' },
    km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

async function encryptData(passphrase, obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const data = new TextEncoder().encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return {
    salt: btoa(String.fromCharCode(...salt)),
    iv: btoa(String.fromCharCode(...iv)),
    data: btoa(String.fromCharCode(...new Uint8Array(cipher)))
  };
}

async function decryptData(passphrase, blob) {
  const salt = Uint8Array.from(atob(blob.salt), c => c.charCodeAt(0));
  const iv = Uint8Array.from(atob(blob.iv), c => c.charCodeAt(0));
  const key = await deriveKey(passphrase, salt);
  const cipher = Uint8Array.from(atob(blob.data), c => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return JSON.parse(new TextDecoder().decode(plain));
}

async function saveEncryptedToStorage(newKeys) {
  const pass = prompt('Crea una contraseña para cifrar las wallets en tu navegador:');
  if (!pass) return;
  try {
    // combinar keys existentes cifradas + nuevas
    let existing = [];
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      try {
        const askPass = prompt('¿Contraseña para desbloquear wallets existentes en storage? (deja vacío para sobrescribir)');
        if (askPass) existing = await decryptData(askPass, JSON.parse(raw));
      } catch (_) {}
    }
    const combined = Array.from(new Set([...(existing || []), ...(newKeys || [])]));
    const blob = await encryptData(pass, combined);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(blob));
    log(`🔒 ${combined.length} wallets cifradas guardadas en tu navegador`, 'ok');
  } catch (e) {
    log('❌ Error cifrando: ' + e.message, 'err');
  }
}

async function loadFromStorage() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return log('No hay wallets guardadas en el navegador', 'warn');
  const pass = prompt('Contraseña para descifrar wallets:');
  if (!pass) return;
  try {
    const blob = JSON.parse(raw);
    const keys = await decryptData(pass, blob);
    const r = await api.post('/api/wallets/load', { keys });
    if (r.ok) {
      const { wallets } = await api.get('/api/wallets');
      state.wallets = wallets || [];
      renderWallets();
      log(`📂 ${r.added} wallets cargadas desde storage cifrado`, 'ok');
    }
  } catch (e) {
    log('❌ Error descifrando: ' + e.message, 'err');
  }
}

// ---------- Settings persistence ----------
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      network: state.currentNetwork?.key || null,
      rpc: $('rpcInput').value,
      url: $('launchpadUrl').value,
      mode: state.mode
    }));
  } catch (_) {}
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if (s.rpc) $('rpcInput').value = s.rpc;
    if (s.url) $('launchpadUrl').value = s.url;
    if (s.mode) state.mode = s.mode;
    return s;
  } catch (_) { return {}; }
}

// ---------- Init ----------
async function init() {
  const token = prompt('Token local de la terminal o PANEL_TOKEN (solo en memoria)');
  if (!token) return setStatus('Recargá para autenticar el panel', false);
  panelAuth = `Bearer ${token.trim()}`;
  loadSettings();
  renderModes();

  const nets = await api.get('/api/networks');
  if (!nets.networks) return setStatus('Token inválido. Recargá el panel', false);
  state.networks = nets.networks;

  // pref current network from settings or from server
  const settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
  const preferred = settings.network || nets.current?.key || 'monad';
  state.currentNetwork = state.networks.find(n => n.key === preferred) || state.networks[0];
  renderNetworks();

  if (nets.current) {
    setStatus(`${nets.current.name} · chainId ${nets.current.chainId}`, true);
    $('chainIdPill').textContent = 'chainId ' + nets.current.chainId;
    $('networkStatus').textContent = `✓ ${nets.current.name} — ${nets.current.rpc || ''}`;
  } else {
    setStatus('desconectado', false);
  }

  // wallets/proxies actuales
  const w = await api.get('/api/wallets');
  state.wallets = w.wallets || [];
  renderWallets();

  const p = await api.get('/api/proxies');
  state.proxies = p;
  updateProxyPill();

  // Event listeners
  $('btnConnectNetwork').addEventListener('click', connectNetwork);
  $('btnLoadProxies').addEventListener('click', loadProxies);
  $('btnClearProxies').addEventListener('click', clearProxies);
  $('btnLoadWallets').addEventListener('click', loadWallets);
  $('btnCheckBalances').addEventListener('click', checkBalances);
  $('btnClearWallets').addEventListener('click', clearWallets);
  $('btnSaveStorage').addEventListener('click', () => {
    const raw = $('privateKeys').value.split('\n').map(s => s.trim()).filter(Boolean);
    if (raw.length === 0) return log('Pega las private keys que quieras cifrar', 'warn');
    saveEncryptedToStorage(raw);
  });
  $('btnLoadStorage').addEventListener('click', loadFromStorage);
  $('btnScrape').addEventListener('click', scrapeUrl);
  $('btnStart').addEventListener('click', startMint);
  $('btnStop').addEventListener('click', stopMint);
  $('btnClearTerm').addEventListener('click', () => { terminalEl.innerHTML = ''; });

  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }

  // Reloj
  setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString('en-US', { hour12: false }); }, 1000);

  connectStream();

  // Aviso local si hay storage
  if (localStorage.getItem(STORAGE_KEY)) {
    log('💾 Hay wallets cifradas guardadas. Usa "📂 Cargar de storage" para restaurar.', 'info');
  }

  log('🚀 SNIPER ULTRA FUSION v3.0 listo', 'ok');
  log('   Backend Node.js activo · SSE conectado · sin CORS · rotación de proxies real', 'dim');
}

document.addEventListener('DOMContentLoaded', init);
