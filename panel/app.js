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

function ts() { return new Date().toTimeString().slice(0, 8); }

function log(msg, cls = 'plain') {
  const line = document.createElement('div');
  line.className = 'ln ln-' + cls;
  const text = String(msg).replace(/^\s*(?:\p{Extended_Pictographic}|[✓⚠])\uFE0F?\s*/u, '');
  line.innerHTML = `<time>${ts()}</time><span>${escapeHtml(text)}</span>`;
  terminalEl.appendChild(line);
  terminalEl.scrollTop = terminalEl.scrollHeight;
  const note = document.querySelector('dialog[open] .dialog-note');
  if (note && ['err', 'warn'].includes(cls)) note.textContent = text;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function short(a) { return a ? `${a.slice(0, 6)}...${a.slice(-4)}` : '—'; }

function setRunning(running, preview) {
  state.running = running;
  state.activePreview = preview;
  $('btnStart').disabled = running;
  $('btnStop').disabled = !running;
  for (const el of document.querySelectorAll('#card-mint > :not(.actions):not(#mintFeedback), .strategy, .network')) {
    el.inert = running;
  }
  $('preview').dispatchEvent(new Event('change'));
}

function setMode(text, live) {
  const el = $('modeIndicator');
  el.textContent = text;
  el.classList.toggle('live', live);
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
    const r = await fetch(path, { headers: { Authorization: panelAuth }, redirect: 'error' });
    return r.json();
  },
  async post(path, body = {}) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: panelAuth },
      redirect: 'error',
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
  mode: 'auto',
  running: false
};

const MODES = [
  { id: 'auto',        title: 'Automático',  desc: 'Verifica el contrato ERC-721 en la red elegida antes de actuar.' },
  { id: 'watch',       title: 'Vigilar',     desc: 'Espera la apertura y simula una vez, sin firmar. Hasta 360 comprobaciones.' },
  { id: 'monitor',     title: 'Monitor',     desc: 'Espera hasta que abra la venta para ejecutar el mint.' },
  { id: 'informative', title: 'Informativo', desc: 'Comprueba la venta y el saldo de cada wallet.' },
  { id: 'ultra-fast',  title: 'Ultra Fast',  desc: 'Procesa en paralelo las wallets autorizadas.' },
  { id: 'instant',     title: 'Instant',     desc: 'Duplica la tarifa estimada de gas dentro del límite de la red.' },
  { id: 'mirror',      title: 'Mirror Mint', desc: 'Espera un mint confirmado y simula con cada wallet.' }
];

// ---------- Render ----------
function renderNetworks() {
  const grid = $('networkGrid');
  grid.replaceChildren(...state.networks.map(n => new Option(
    n.key === 'custom' ? 'Otra red EVM…' : `${n.name} · ${n.chainId}`, n.key)));
  grid.value = state.currentNetwork?.key || 'monad-testnet';
  grid.onchange = networkFields;
}

function filterNetworks() {
  const grid = $('networkGrid');
  const query = $('networkSearch').value.trim().toLowerCase();
  const results = $('networkResults');
  const matches = [...grid.options].filter(option => option.text.toLowerCase().includes(query));
  results.replaceChildren(...matches.map(option => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = option.text;
    if (option.selected) button.setAttribute('aria-current', 'true');
    button.onclick = () => {
      if (grid.value !== option.value) {
        grid.value = option.value;
        networkFields();
      }
      toggleNetworks(false);
    };
    return button;
  }));
  results.scrollTop = 0;
  $('noNetworks').hidden = matches.length !== 0;
}

function toggleNetworks(open) {
  $('networkToggle').setAttribute('aria-expanded', String(open));
  $('networkPicker').hidden = !open;
  $('networkSettings').hidden = open;
  $('card-proxies').hidden = open;
  if (open) {
    $('networkSearch').value = '';
    filterNetworks();
    $('networkSearch').focus();
  } else if ($('card-network').open) {
    $('networkToggle').focus();
  }
}

function networkFields() {
  $('networkChoice').textContent = $('networkGrid').selectedOptions[0]?.text || 'Elegir red';
  const custom = $('networkGrid').value === 'custom';
  $('customNetwork').hidden = !custom;
  $('rpcInput').value = '';
  $('backupRpc').value = '';
  $('rpcLabel').textContent = custom ? 'RPC de la red' : 'RPC personalizado (opcional)';
  $('card-network').querySelector('.dialog-note').textContent = '';
  $('networkStatus').textContent = state.currentNetwork ? `Conectado a ${state.currentNetwork.name}` : 'Sin conectar';
}

function displayLimit(limit) {
  if (limit && limit.chainId !== state.currentNetwork?.chainId) return;
  state.limit = limit;
  $('sessionLimit').readOnly = !!limit;
  $('sessionLimit').value = limit ? ethers.formatEther(limit.limitWei) : '';
  $('remaining').textContent = limit
    ? `Disponible para nuevos lotes: ${amount(limit.remainingWei, state.currentNetwork.currency)}. Se reserva el máximo antes de firmar.`
    : 'Se fija al iniciar la primera firma y dura hasta reiniciar el servidor.';
}

const accessGuides = new Map([
  ['pending', ['Confirmación pendiente', 'Revisá la transacción anterior en el explorador antes de volver a intentar.']],
  ['seadrop-private', ['SeaDrop · acceso privado', 'Consultá en el registro qué exige la colección: lista, firma o tenencia de NFT. Usá el sitio oficial para esa fase.']],
  ['seadrop', ['SeaDrop · fase pública', 'Simulá primero. El envío público requiere contrato directo y autorización expresa.']],
  ['thirdweb', ['Formato thirdweb · por fases', 'El envío requiere una fase pública en moneda nativa. Las listas privadas solo se simulan.']],
  ['merkle', ['Revisá la prueba Merkle', 'Usá la prueba oficial de esa wallet y fase. Pegala en Prueba Merkle y simulá con una sola dirección.']],
  ['credential', ['Falta la autorización individual', 'Pedí la prueba o firma en el sitio oficial. Para ingresarla a mano, seleccioná una sola wallet.']],
  ['quota', ['Cupo insuficiente', 'Comprobá cuántos NFT le quedan a cada wallet y ajustá la cantidad.']],
  ['denied', ['Acceso rechazado', 'Verificá la dirección y la fase en el sitio oficial. Las wallets rechazadas quedan fuera del lote.']],
  ['unknown', ['Verificación incompleta', 'Revisá el motivo en el informe y comprobá la red y el contrato antes de repetir la simulación.']],
  ['direct', ['Mint directo · simulación', 'Revisá los resultados por wallet y el coste máximo con gas. La disponibilidad puede cambiar.']]
]);

function showPreparation(report) {
  const guide = accessGuides.get(report.hint);
  $('accessGuide').hidden = !guide;
  $('accessTitle').textContent = guide?.[0] || '';
  $('accessNext').textContent = guide?.[1] || '';
  $('preparedCount').hidden = !report.rows.length;
  const ready = report.rows.filter(row => row.status === 'ok').length;
  $('preparedCount').textContent = `${ready} de ${report.rows.length} con simulación correcta`;
  $('preparedRows').replaceChildren(...report.rows.map(row => {
    const item = document.createElement('li');
    const wallet = document.createElement('code');
    const detail = document.createElement('span');
    item.dataset.status = row.status;
    wallet.textContent = row.wallet;
    detail.textContent = row.status === 'ok' && row.maxGasWei != null && row.valueWei != null
      ? `Simulada · hasta ${amount(BigInt(row.valueWei) + BigInt(row.maxGasWei), report.currency)}`
      : row.detail;
    item.append(wallet, detail);
    return item;
  }));
  $('preparation').hidden = !report.rows.length && !guide;
}

function showNetwork(network) {
  if (state.currentNetwork && (state.currentNetwork.chainId !== network.chainId ||
      state.currentNetwork.currency !== network.currency)) {
    if (!$('urlRow').hidden) $('toggleUrl').click();
    $('individualAccess').checked = false;
    for (const field of ['manualContract', 'launchpadUrl', 'manualSalt', 'manualSignature', 'manualProof',
      'manualLimit', 'manualTimestamp', 'previewAddresses']) $(field).value = '';
    $('quantity').value = '1';
    $('manualPrice').value = '0';
    $('mintFeedback').replaceChildren();
    $('lastReport').hidden = true;
    renderWallets();
    $('radar').close();
  }
  if (state.currentNetwork) {
    $('budget').value = '';
    $('preview').checked = true;
    $('preview').dispatchEvent(new Event('change'));
  }
  state.currentNetwork = state.networks.find(n => n.key === network.key && n.chainId === network.chainId) || network;
  displayLimit(network.sessionLimit);
  $('preparation').hidden = true;
  $('mintHint').textContent = network.chainId === 10143
    ? 'En Monad Testnet usá solo el contrato WhitelistTestNFT.'
    : 'ERC-721 con precio, apertura y permisos verificables en esta red.';
  $('toggleUrl').hidden = network.key === 'custom';
  if (network.key === 'custom') {
    $('customChain').value = network.chainId;
    $('customCurrency').value = network.currency;
  }
  $('discover').hidden = false;
  $('publicDrop').checked = false;
  $('budgetCurrency').textContent = `(${state.currentNetwork.currency || ''})`;
  $('networkGrid').value = network.key;
  networkFields();
  $('networkName').textContent = network.name;
  $('chainIdPill').textContent = `Chain ID ${network.chainId}`;
  $('latency').textContent = Number.isFinite(network.rpcMs) ? ` · ${network.rpcMs} ms` : '';
  $('networkStatus').textContent = `Conectado a ${network.name}`;
  setStatus('Conectado', true);
  updateSummary();
}

function renderModes() {
  const grid = $('modeGrid');
  grid.replaceChildren(...MODES.map(m => new Option(m.title, m.id)));
  grid.value = MODES.find(m => m.id === state.mode)?.id || 'auto';
  grid.onchange = () => {
    state.mode = grid.value;
    const mode = MODES[grid.selectedIndex];
    $('modeDescription').textContent = grid.title = mode.desc;
    $('modeDescription').hidden = mode.id === 'auto';
  };
  grid.onchange();
}

const amount = (wei, unit) => `${ethers.formatEther(wei).replace(/\.0$/, '')} ${unit}`;

const mintNotices = [];
const seenOpenings = new Set();
function mintNotice(text, important = false) {
  try {
    mintNotices.unshift(`${new Date().toLocaleTimeString()} · ${text}`);
    mintNotices.length = Math.min(10, mintNotices.length);
    $('mintCount').textContent = mintNotices.length;
    $('mintAlerts').textContent = mintNotices.join('\n');
    const level = $('mintLevel').value;
    if (document.hidden && (level === 'all' || (level === 'critical' && important))
        && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification('Mint · Actividad', { body: text });
    }
  } catch { /* Desktop notifications are optional. */ }
}
function noticeOpenings(scan, quantity) {
  let fresh = 0, last = 0;
  for (const item of scan.matches) {
    const limited = Number(item.remaining) < 2 * quantity;
    const key = `${scan.chainId}:${item.address}:${item.block}:${limited}`;
    if (seenOpenings.has(key)) continue;
    seenOpenings.add(key);
    if (seenOpenings.size > 100) seenOpenings.delete(seenOpenings.values().next().value);
    fresh++;
    if (limited) last++;
  }
  if (fresh) mintNotice(`Aperturas detectadas: ${fresh}.` + (last ? ` Con un último lote disponible: ${last}.` : ''), last > 0);
}
function noticeResult(r) {
  if (r.pending?.length) return mintNotice(`Envíos pendientes: ${r.pending.length}. Revisá antes de repetir.`, true);
  if (r.error) return mintNotice('Proceso interrumpido. Revisá el informe.', true);
  if (r.recovered) return mintNotice('Intento anterior revisado. Sin nuevos envíos.', true);
  if (r.stopped) return mintNotice('Proceso detenido.', true);
  const count = (r.preview ? r.simulated : r.results)?.length || 0;
  const issues = (r.errors?.length || 0) + (r.skipped?.length || 0);
  mintNotice((r.preview ? `Simulación: ${count} correctas.` : `Confirmaciones: ${count}.`) +
    (issues ? ` Errores u omisiones: ${issues}.` : ''), !r.preview || !count || issues > 0);
}
let scanTimer;
async function scanOpenings() {
  clearTimeout(scanTimer);
  const button = $('scanAgain');
  if (button.disabled) return;
  const quantity = Number($('quantity').value);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    return mintError('Revisá la cantidad por wallet antes de buscar aperturas.', 'quantity');
  }
  if (!$('radar').open) $('radar').showModal();
  $('opportunities').replaceChildren();
  $('scanStatus').textContent = 'Comprobando bloques recientes…';
  button.disabled = true;
  try {
    const scan = await api.post('/api/discovery', { chainId: state.currentNetwork?.chainId, quantity });
    if (!scan.ok) throw new Error(scan.error);
    if (!$('radar').open || state.currentNetwork?.chainId !== scan.chainId) return;
    noticeOpenings(scan, quantity);
    $('scanStatus').textContent = `Bloques ${scan.fromBlock}–${scan.toBlock}: ${scan.matches.length} aperturas verificadas.` +
      (scan.unverified ? ` Sin verificar: ${scan.unverified}.` : '') +
      (scan.truncated ? ' Se revisaron los 10 eventos más recientes.' : '');
    if (!scan.matches.length) {
      $('scanStatus').textContent += ' Nueva búsqueda en 20 segundos mientras esta ventana esté abierta.';
      scanTimer = setTimeout(() => { if ($('radar').open) scanOpenings(); }, 20000);
    }
    for (const item of scan.matches) {
      const choice = document.createElement('button');
      choice.title = item.address;
      choice.textContent = `${short(item.address)} · ${amount(item.unitWei, state.currentNetwork.currency)} · ${item.remaining} disponibles`;
      choice.addEventListener('click', () => {
        if (state.currentNetwork?.chainId !== scan.chainId) return;
        if (!$('urlRow').hidden) $('toggleUrl').click();
        $('individualAccess').checked = false;
        $('manualContract').value = item.address;
        $('manualPrice').value = '0';
        $('budget').value = '';
        $('modeGrid').value = 'auto';
        $('preview').checked = true;
        $('modeGrid').dispatchEvent(new Event('change'));
        $('radar').close();
        $('manualContract').focus();
        $('mintFeedback').className = '';
        $('mintFeedback').textContent = `Precio observado: ${amount(item.unitWei, state.currentNetwork.currency)}. ` +
          (BigInt(item.unitWei) ? 'Indicá tu máximo por NFT para simular.' : 'Listo para comprobar las wallets.');
      });
      $('opportunities').append(choice);
    }
  } catch (err) {
    $('scanStatus').textContent = err.message || 'No se pudo consultar la red.';
    if ($('radar').open) mintNotice('Radar interrumpido. Volvé a consultar las aperturas.', true);
  } finally { button.disabled = false; }
}

function renderReport(report) {
  const money = wei => amount(wei, report.currency);
  $('paperDetail').hidden = false;
  $('paperStatus').dataset.risk = report.risk;
  $('paperStatus').textContent = { blocked: 'Bloqueado', review: 'Requiere revisión', simulated: 'Simulación correcta' }[report.risk];
  const address = report.contract || 'Sin contrato verificado';
  $('paperContract').replaceChildren(address.slice(0, 22), document.createElement('wbr'),
    `${address.slice(22)}\nRed ${report.chainId} · ${report.quantity} por wallet`);
  $('checks').replaceChildren(...report.checks.map(text => {
    const li = document.createElement('li');
    li.textContent = text;
    return li;
  }));
  const totals = [['NFT simulados', report.nfts]];
  if (report.nfts && report.estimatedPerNftWei != null && report.estimatedTotalWei != null) {
    totals.push(['Costo estimado por NFT', money(report.estimatedPerNftWei)],
      ['Lote con gas estimado', money(report.estimatedTotalWei)]);
  }
  if (report.nfts) totals.push(['Precio del lote', money(report.valueWei)],
    ['Gas estimado a tarifa máxima', money(report.estimatedGasWei)],
    ['Gas máximo', money(report.maxGasWei)],
    ['Equilibrio por NFT con gas máximo', money(report.breakEvenWei)],
    ['Máximo con gas de ejecución', money(report.maxTotalWei)]);
  $('totals').replaceChildren(...totals.map(([name, value]) => {
    const row = document.createElement('div');
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = value;
    row.append(dt, dd);
    return row;
  }));
  $('walletDetails').hidden = !report.rows.length;
  $('walletDetails').open = report.risk !== 'simulated';
  $('outcomes').replaceChildren(...report.rows.map(item => {
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('strong'), detail = document.createElement('span');
    label.textContent = item.wallet;
    detail.textContent = item.detail;
    row.append(label, detail);
    return row;
  }));
  $('scenario').hidden = !report.nfts;
  $('saleCurrency').textContent = `(${report.currency})`;
  $('netSale').value = '';
  $('margin').textContent = '';
  let attempt = 0;
  $('replay').onclick = async () => {
    const netSale = $('netSale').value.trim();
    const current = ++attempt;
    const r = await api.post('/api/paper/scenario', { id: report.id, netSale })
      .catch(() => ({ error: 'No se pudo calcular el escenario.' }));
    if (current !== attempt || $('paperList').value !== report.id || netSale !== $('netSale').value.trim()) return;
    if (!r.ok) { $('margin').textContent = r.error; return; }
    const { minSold, marginWei } = r.scenario;
    const recovery = minSold === null ? 'Ni vendiendo todo el lote se cubre el costo máximo.'
      : `Ventas para cubrir el costo máximo: ${minSold} de ${report.nfts}.`;
    $('margin').textContent = `Margen hipotético con gas máximo: ${money(marginWei)} si vendés todo. ${recovery}`;
  };
}

async function showHistory(latest) {
  const list = $('paperList');
  $('paperDetail').hidden = list.hidden = true;
  $('paperStatus').removeAttribute('data-risk');
  $('paperStatus').textContent = 'Cargando simulaciones…';
  $('paper').showModal();
  const data = await api.get('/api/paper').catch(() => ({ error: 'No se pudo abrir el historial.' }));
  const records = data.records || [];
  if (latest && !records.some(r => r.id === latest.id)) records.unshift(latest);
  if (!records.length) {
    $('paperStatus').textContent = data.error || 'Todavía no hay simulaciones guardadas.';
    return;
  }
  list.replaceChildren(...records.map(r => new Option(
    `${new Date(r.at).toLocaleString('es-NI', { dateStyle: 'short', timeStyle: 'short', hour12: false })} · ${short(r.contract)}`, r.id)));
  if (latest) list.value = latest.id;
  list.hidden = false;
  list.onchange = () => renderReport(records[list.selectedIndex]);
  list.onchange();
}

function updateSummary() {
  const addresses = $('previewAddresses').value.trim().split(/\s+/).filter(Boolean).length;
  const count = addresses || state.wallets.length;
  const qty = Number($('quantity').value);
  const valid = Number.isInteger(qty) && qty >= 1 && qty <= 100;
  const currency = state.currentNetwork?.currency || '';
  const price = $('manualPrice').value.trim();
  $('addressCount').textContent = `${addresses} ${addresses === 1 ? 'dirección' : 'direcciones'}`;
  $('batchCount').textContent = count;
  $('nftCount').textContent = valid ? count * qty : '—';
  $('currency').textContent = currency.length > 4 ? '' : currency;
  document.querySelector('label[for=manualPrice]').textContent =
    currency.length > 4 ? `Máximo por NFT (${currency})` : 'Máximo por NFT';
  $('batchPrice').textContent = '—';
  if (valid && currency && /^\d+(?:\.\d{1,18})?$/.test(price)) {
    try {
      const total = ethers.parseEther(price) * BigInt(qty * count);
      $('batchPrice').textContent = `${ethers.formatEther(total).replace(/\.0$/, '')} ${currency}`;
    } catch { /* El precio no cabe en el formato de la red. */ }
  }
}

function renderWallets(balances = null) {
  if (!balances) $('preparation').hidden = true;
  const box = $('walletList');
  box.innerHTML = '';
  state.wallets.forEach((w, i) => {
    const row = document.createElement('div');
    row.className = 'wallet-row';
    const bal = balances ? balances[i] : null;
    row.innerHTML = `
      <span class="wallet-addr">#${i + 1} ${escapeHtml(short(w.address))}</span>
      <span class="wallet-right">
        <span class="wallet-balance ${bal ? (bal.ok ? 'ok' : 'low') : ''}">
          ${bal ? escapeHtml(bal.balance) : '—'}
        </span>
        <button class="wallet-remove" data-address="${escapeHtml(w.address)}" aria-label="Eliminar wallet ${i + 1}"><svg class="icon"><use href="#close"/></svg></button>
      </span>
    `;
    box.appendChild(row);
  });
  box.querySelectorAll('.wallet-remove').forEach(b => {
    b.addEventListener('click', () => removeWallet(b.dataset.address));
  });
  $('walletCount').textContent = state.wallets.length;
  $('walletCountPill').textContent = `${state.wallets.length} ${state.wallets.length === 1 ? 'wallet' : 'wallets'}`;
  updateSummary();
}

function updateProxyPill() {
  $('proxyCountPill').textContent = `${state.proxies.count} proxies${state.proxies.dead ? ` (${state.proxies.dead} muertos)` : ''}`;
}

function setStatus(txt, on) {
  $('statusText').textContent = txt;
  $('statusDot').classList.toggle('on', !!on);
}

// ---------- SSE (live logs) ----------
async function connectStream() {
  const result = await api.post('/api/stream-ticket').catch(() => null);
  if (!result) {
    setStatus('Reconectando…', false);
    return setTimeout(connectStream, 3000);
  }
  if (!result.ticket) return setStatus('Recargá para entrar', false);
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
      showNetwork(n);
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
      setMode(`Monitor #${count}${available ? ' · abierto' : ''}`, true);
    } catch (_) {}
  });
  es.addEventListener('run-complete', (e) => {
    try {
      const r = JSON.parse(e.data);
      setRunning(false);
      noticeResult(r);
      if (r.paper) {
        const report = r.paper;
        if (report.chainId === state.currentNetwork?.chainId) showPreparation(report);
        $('lastReport').hidden = false;
        $('lastReport').textContent = report.nfts
          ? `Ver informe · Máximo con gas: ${amount(report.maxTotalWei, report.currency)}`
          : 'Ver informe y motivos';
        $('lastReport').onclick = () => showHistory(report);
      }
      const pending = r.pending?.length || 0;
      setMode(r.error ? 'error' : r.stopped ? 'detenido' : pending ? 'pendiente' : r.preview ? 'simulación' : 'terminado', false);
      $('mintFeedback').className = r.error || r.errors?.length ? 'error' : '';
      $('mintFeedback').textContent = r.error || (r.reason
        ? `${r.reason}. Con permiso y cupo: ${r.eligible.length}. No se simuló el mint. `
        : r.recovered ? 'Intento anterior, sin nuevos envíos. ' : '') + [
        r.preview ? `Simuladas: ${r.simulated.length}` : `Confirmadas: ${r.results.length}`,
        `Omitidas: ${r.skipped.length}`, `Pendientes: ${pending}`, `Errores: ${r.errors.length}`
      ].join(' · ');
      log($('mintFeedback').textContent, r.error || r.errors?.length ? 'err' : pending || r.reason ? 'warn' : 'info');
      if (r.success && !r.preview && !pending && r.results?.length && !r.recovered) playSound();
    } catch (_) {}
  });
  es.addEventListener('running', (e) => {
    try {
      const { running, preview, sessionLimit } = JSON.parse(e.data);
      if (sessionLimit || (sessionLimit === null && state.limit)) displayLimit(sessionLimit);
      setRunning(running, preview);
    } catch (_) {}
  });
  es.onerror = () => {
    setStatus('Reconectando…', false);
    es.close();
    setTimeout(connectStream, 3000);
  };
  es.addEventListener('open', () => {
    if (state.currentNetwork) setStatus('Conectado', true);
    log('Actividad en vivo conectada', 'dim');
  });
}

// ---------- Actions ----------
async function connectNetwork() {
  const key = $('networkGrid').value;
  if (!key) return log('Selecciona una red primero', 'warn');
  const rpc = $('rpcInput').value.trim() || undefined;
  const options = { key, rpc };
  if ($('backupRpc').value.trim()) options.backupRpc = $('backupRpc').value.trim();
  const invalid = (id, message) => {
    $('card-network').querySelector('.dialog-note').textContent = message;
    $(id).focus();
  };
  if (key === 'custom') {
    const id = $('customChain').value.trim();
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return invalid('customChain', 'Ingresá un Chain ID entero y positivo.');
    }
    options.chainId = Number(id);
    const preset = state.networks.find(n => n.chainId === options.chainId);
    if (preset) return invalid('networkToggle', `Elegí ${preset.name} en la lista y usá tu RPC allí.`);
    options.currency = $('customCurrency').value.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{0,11}$/.test(options.currency)) {
      return invalid('customCurrency', 'Ingresá el símbolo de la moneda, por ejemplo ETH.');
    }
    if (!rpc) return invalid('rpcInput', 'Ingresá el RPC HTTPS de esta red.');
  }
  $('networkStatus').textContent = 'Conectando…';
  $('card-network').querySelector('.dialog-note').textContent = '';
  $('btnConnectNetwork').disabled = true;
  const r = await api.post('/api/network/connect', options).catch(() => ({ error: 'Servidor no disponible' }));
  $('btnConnectNetwork').disabled = false;
  if (!r.ok) {
    log('❌ Error conectando: ' + r.error, 'err');
    $('networkStatus').textContent = state.currentNetwork ? `Sigue activa: ${state.currentNetwork.name}` : 'Sin conexión';
  } else {
    showNetwork(r);
    saveSettings();
    $('card-network').close();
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
  if (raw.length === 0) return log('Ingresá las claves privadas antes de cargar las wallets.', 'warn');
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
  const network = state.currentNetwork;
  const r = await api.get('/api/wallets/balances');
  if (network !== state.currentNetwork) return;
  if (r.ok) {
    renderWallets(r.balances);
    const total = r.balances.reduce((s, b) => s + parseFloat(b.balance || 0), 0);
    log(`💵 Total: ${total.toFixed(6)} ${state.currentNetwork?.currency || ''}`, 'ok');
  }
}

let linkVersion = 0;
function resetLink() {
  linkVersion++;
  $('linkChoices').replaceChildren();
  $('linkStatus').textContent = 'Usá un enlace público. Revisá el contrato antes de simular.';
  $('btnScrape').disabled = false;
}

async function scrapeUrl() {
  if (state.running) return;
  const url = $('launchpadUrl').value.trim();
  resetLink();
  const version = linkVersion;
  const status = $('linkStatus');
  const network = state.currentNetwork;
  if (!network || !url) { status.textContent = 'Conectá una red y pegá un enlace público.'; return; }
  $('btnScrape').disabled = true;
  status.textContent = 'Buscando contratos ERC-721 en la red conectada…';
  const valid = () => version === linkVersion && network === state.currentNetwork && !state.running;
  try {
    const r = await api.post('/api/links', { url, chainId:network.chainId });
    if (!valid()) return;
    if (!r.ok || r.chainId !== network.chainId) { status.textContent = r.error || 'Revisá la red.'; return; }
    if (!r.contracts.length) { status.textContent = `${r.platform}: sin ERC-721 visible. Probá el enlace del explorador o pegá el contrato oficial.`; return; }
    status.textContent = `${r.platform} · ${network.name}${r.networkExplicit ? '' : ' (red elegida por vos)'}. ${r.contracts.length > 1 ? 'Hay varios contratos. ' : ''}Compará con la fuente oficial y elegí para simular.`;
    for (const address of r.contracts) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = address;
      button.onclick = () => {
        if (!valid()) return;
        $('toggleUrl').click();
        for (const id of ['manualSalt','manualSignature','manualProof','manualLimit','manualTimestamp']) $(id).value = '';
        $('manualPrice').value = '0';
        $('individualAccess').checked = false;
        $('manualContract').value = address;
        $('preview').checked = true;
        $('preview').dispatchEvent(new Event('change'));
        $('preparation').hidden = $('lastReport').hidden = true;
        $('mintFeedback').textContent = `${r.platform} · Contrato seleccionado. Máximo en cero: solo mint gratuito.`;
        updateSummary();
        $('manualContract').focus();
      };
      $('linkChoices').append(button);
    }
  } catch {
    if (valid()) status.textContent = 'No se pudo analizar el enlace. Revisá la conexión y volvé a intentar.';
  } finally { if (version === linkVersion) $('btnScrape').disabled = false; }
}

function mintError(message, field) {
  $('mintFeedback').className = 'error';
  $('mintFeedback').textContent = message;
  $(field || 'mintFeedback').focus();
  log(message, 'err');
}

async function startMint(checkOnly = false) {
  if (state.running) return;
  if (!state.currentNetwork) {
    $('card-network').showModal();
    $('networkStatus').textContent = 'Conectá una red para continuar.';
    return;
  }
  const url = $('launchpadUrl').value.trim();
  if (url) return mintError('Analizá el enlace y elegí el contrato, o quitá la URL.', 'btnScrape');
  const addresses = $('previewAddresses').value.trim().split(/\s+/).filter(Boolean);
  if (addresses.length) {
    if (!$('preview').checked || url) {
      return mintError('Usá solo el contrato con la simulación activada', 'previewAddresses');
    }
    if (addresses.length > 100 || addresses.some(a => !/^0x[\da-f]{40}$/i.test(a) || !ethers.isAddress(a) || a === ethers.ZeroAddress)) {
      return mintError('Ingresá hasta 100 direcciones públicas válidas, una por línea', 'previewAddresses');
    }
    if (new Set(addresses.map(a => a.toLowerCase())).size !== addresses.length) {
      return mintError('Quitá las direcciones repetidas', 'previewAddresses');
    }
  } else if (state.wallets.length === 0) {
    if (!$('preview').checked) return mintError('Cargá las wallets que querés usar desde la pestaña Wallets.');
    return mintError('Ingresá direcciones públicas para simular o cargá wallets', 'previewAddresses');
  }
  const manual = {
    contract: $('manualContract').value.trim() || null,
    price: $('manualPrice').value.trim() || null,
    budget: $('preview').checked ? null : $('budget').value.trim(),
    publicDrop: !$('preview').checked && $('publicDrop').checked,
    sessionLimit: $('sessionLimit').value.trim() || $('budget').value.trim(),
    salt: $('manualSalt').value.trim() || null,
    individualAccess: $('individualAccess').checked,
    signature: $('manualSignature').value.trim() || null,
    proof: $('manualProof').value.trim() || null,
    limit: $('manualLimit').value.trim() || null,
    timestamp: $('manualTimestamp').value.trim() || null
  };

  if (!url && !manual.contract) {
    return mintError('Pegá el contrato NFT o la URL de mint', 'manualContract');
  }
  if (manual.contract && (!ethers.isAddress(manual.contract) || manual.contract === ethers.ZeroAddress)) {
    return mintError('Verificá la dirección del contrato NFT', 'manualContract');
  }
  if (!$('preview').checked && !manual.contract) {
    return mintError('Analizá la URL y verificá el contrato antes de enviar', 'manualContract');
  }
  if (state.mode === 'mirror' && !manual.contract) {
    return mintError('Mirror Mint requiere el contrato NFT', 'manualContract');
  }

  const quantity = Number($('quantity').value);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
    return mintError('La cantidad debe ser un entero entre 1 y 100', 'quantity');
  }
  if (!/^\d+(?:\.\d{1,18})?$/.test(manual.price || '')) {
    return mintError('Usá punto decimal y hasta 18 decimales para el precio máximo', 'manualPrice');
  }
  const { chainId, name } = state.currentNetwork;
  const preview = checkOnly || $('preview').checked;
  if (checkOnly && !manual.budget) manual.budget = null;
  if (state.mode === 'watch' && url) return mintError('Vigilar requiere la dirección del contrato sin URL.', 'manualContract');
  if (!preview && (!/^\d+(?:\.\d{1,18})?$/.test(manual.budget) || !/[1-9]/.test(manual.budget))) {
    return mintError('Indicá un presupuesto positivo con gas, con hasta 18 decimales.', 'budget');
  }
  if (!preview) {
    if (!/^\d+(?:\.\d{1,18})?$/.test(manual.sessionLimit)) return mintError('Revisá el límite de sesión.', 'sessionLimit');
    const remaining = state.limit ? BigInt(state.limit.remainingWei) : ethers.parseEther(manual.sessionLimit);
    if (ethers.parseEther(manual.budget) > remaining) return mintError('El lote excede el límite disponible de esta red.', 'budget');
    if (!window.confirm(`${name} (${chainId})\n${manual.contract || url}\n${quantity} NFT por wallet, hasta ${manual.price} por NFT. ${state.wallets.length} wallets cargadas.\nMáximo con gas de ejecución: ${manual.budget} ${state.currentNetwork.currency}. No incluye cargos adicionales de la red.\nDisponible en la sesión: ${amount(remaining, state.currentNetwork.currency)}.\n¿Autorizar el envío?`)) return;
  }
  saveSettings();
  setRunning(true, preview);
  $('preparation').hidden = true;
  $('mintFeedback').className = '';
  $('lastReport').hidden = true;
  $('mintFeedback').textContent = state.mode === 'watch' ? 'Vigilando la apertura…' : preview ? 'Simulando…' : 'Verificando antes de enviar…';
  setMode(MODES.find(m => m.id === state.mode).title, true);
  try {
    const r = await api.post('/api/mint', { url, mode: state.mode, quantity, manual, chainId, preview,
      selected: preview ? undefined : state.wallets.map(w => w.address),
      addresses: addresses.length ? addresses : undefined });
    if (!r.ok) throw new Error(r.error || 'No se pudo iniciar');
  } catch (err) {
    setRunning(false);
    setMode('error', false);
    mintError(err.message);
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
      mode: state.mode
    }));
  } catch (_) {}
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if (s.mode) state.mode = s.mode;
    return s;
  } catch (_) { return {}; }
}

// ---------- Init ----------
async function init(nets) {
  const settings = loadSettings();
  renderModes();

  state.networks = nets.networks;

  // La selección guardada no acredita una conexión activa.
  const preferred = nets.current?.key || settings.network || 'monad-testnet';
  renderNetworks();
  $('networkGrid').value = state.networks.find(n => n.key === preferred)?.key || state.networks[0]?.key;
  networkFields();
  $('networkToggle').onclick = () => toggleNetworks($('networkPicker').hidden);
  $('networkSearch').oninput = filterNetworks;
  $('networkPicker').onkeydown = event => {
    const search = $('networkSearch');
    const first = $('networkResults').firstElementChild;
    if (event.key === 'Enter' && event.target === search) {
      event.preventDefault();
      first?.click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (event.key === 'ArrowDown') {
        (event.target === search ? first : event.target.nextElementSibling)?.focus();
      } else {
        (event.target.previousElementSibling || search).focus();
      }
    }
  };
  $('card-network').addEventListener('cancel', event => {
    if (!$('networkPicker').hidden) {
      event.preventDefault();
      toggleNetworks(false);
    }
  });
  $('card-network').addEventListener('close', () => {
    toggleNetworks(false);
    if (state.currentNetwork) $('networkGrid').value = state.currentNetwork.key;
    networkFields();
  });
  if (nets.current) {
    showNetwork(nets.current);
  } else {
    setStatus('Sin conexión', false);
    $('networkName').textContent = 'Conectar red';
  }

  // wallets/proxies actuales
  const w = await api.get('/api/wallets');
  state.wallets = w.wallets || [];
  renderWallets();

  const p = await api.get('/api/proxies');
  state.proxies = p;
  updateProxyPill();

  // Event listeners
  document.querySelectorAll('[data-open]').forEach(button => {
    button.addEventListener('click', () => {
      const dialog = $(button.dataset.open);
      dialog.querySelector('.dialog-note').textContent = '';
      dialog.showModal();
    });
  });
  document.querySelectorAll('[data-close]').forEach(button => {
    button.addEventListener('click', () => button.closest('dialog').close());
  });
  $('launchpadUrl').addEventListener('input', () => { $('individualAccess').checked = false; resetLink(); });
  $('manualContract').addEventListener('input', () => { $('individualAccess').checked = false; $('publicDrop').checked = false; });
  $('toggleUrl').addEventListener('click', () => {
    resetLink();
    const opening = $('urlRow').hidden;
    $('urlRow').hidden = !opening;
    $('toggleUrl').setAttribute('aria-expanded', String(opening));
    $('toggleUrl').querySelector('span').textContent = opening ? 'Quitar URL' : 'Usar URL';
    if (opening) $('launchpadUrl').focus();
    else $('launchpadUrl').value = '';
  });
  $('minus').addEventListener('click', () => { $('quantity').stepDown(); $('quantity').dispatchEvent(new Event('input', { bubbles: true })); });
  $('plus').addEventListener('click', () => { $('quantity').stepUp(); $('quantity').dispatchEvent(new Event('input', { bubbles: true })); });
  $('quantity').addEventListener('input', updateSummary);
  $('manualPrice').addEventListener('input', updateSummary);
  $('btnConnectNetwork').addEventListener('click', connectNetwork);
  $('btnLoadProxies').addEventListener('click', loadProxies);
  $('btnClearProxies').addEventListener('click', clearProxies);
  $('btnLoadWallets').addEventListener('click', loadWallets);
  $('btnCheckBalances').addEventListener('click', checkBalances);
  $('btnClearWallets').addEventListener('click', clearWallets);
  $('btnSaveStorage').addEventListener('click', () => {
    const raw = $('privateKeys').value.split('\n').map(s => s.trim()).filter(Boolean);
    if (raw.length === 0) return log('Ingresá las claves privadas que querés cifrar.', 'warn');
    saveEncryptedToStorage(raw);
  });
  $('btnLoadStorage').addEventListener('click', loadFromStorage);
  $('btnScrape').addEventListener('click', scrapeUrl);
  $('discover').addEventListener('click', scanOpenings);
  $('scanAgain').addEventListener('click', scanOpenings);
  $('radar').addEventListener('close', () => clearTimeout(scanTimer));
  $('history').addEventListener('click', () => showHistory());
  $('netSale').addEventListener('input', () => { $('margin').textContent = ''; });
  function updatePreview() {
    const publicOnly = !!$('previewAddresses').value.trim();
    const readOnly = publicOnly || ['watch', 'informative'].includes($('modeGrid').value);
    if (readOnly) $('preview').checked = true;
    $('preview').disabled = readOnly;
    const preview = state.running ? state.activePreview : $('preview').checked;
    $('preview').closest('label').hidden = state.running;
    $('budgetRow').hidden = preview;
    $('publicDrop').checked = false;
    document.querySelector('.addresses').hidden = !preview;
    $('previewAddresses').hidden = !preview;
    $('addressHint').hidden = !preview;
    $('preflight').hidden = preview || state.running;
    $('btnStart').querySelector('span').textContent = $('modeGrid').value === 'watch' ? 'Vigilar apertura' :
      preview ? 'Simular mint' : 'Revisar envío';
    $('previewHint').textContent = publicOnly ? 'Las direcciones públicas solo permiten simular.'
      : preview ? 'Sin firmar ni enviar transacciones.' : 'Al confirmar, se firmará y se podrá gastar saldo.';
    $('card-mint').classList.toggle('sending', !preview);
    $('executionState').textContent = state.running
      ? (preview ? 'Simulando' : 'Envío en curso')
      : (preview ? 'Simulación' : 'Modo envío');
    updateSummary();
  }
  $('preview').addEventListener('change', updatePreview);
  $('modeGrid').addEventListener('change', updatePreview);
  $('previewAddresses').addEventListener('input', updatePreview);
  $('preview').checked = true;
  updatePreview();
  $('btnStart').disabled = state.running;
  $('btnStart').addEventListener('click', () => startMint());
  $('preflight').addEventListener('click', () => startMint(true));
  $('card-mint').addEventListener('input', () => { $('preparation').hidden = true; });
  $('btnStop').addEventListener('click', stopMint);
  $('btnClearTerm').addEventListener('click', () => { terminalEl.innerHTML = ''; });

  // Reloj
  $('clock').textContent = ts();
  setInterval(() => { $('clock').textContent = ts(); }, 1000);

  connectStream();

  // Aviso local si hay storage
  if (localStorage.getItem(STORAGE_KEY)) {
    log('Hay wallets guardadas. Abrilas desde Wallets → Abrir wallets cifradas.', 'info');
  }

  log('Panel listo para simular', 'ok');
  if (nets.current) log(`Red conectada: ${nets.current.name}`, 'info');
  else log('Abrí Conexiones y conectá una red para empezar.', 'warn');
}

document.addEventListener('DOMContentLoaded', () => {
  $('mintTest').onclick = async () => {
    const status = $('mintTestStatus');
    if ($('mintLevel').value === 'off') { status.textContent = 'Activá los avisos para probar.'; return; }
    try {
      if (Notification.permission === 'default') await Notification.requestPermission();
      if (Notification.permission !== 'granted') throw Error();
      new Notification('Mint · Prueba', { body: 'Sin transacciones.' });
      status.textContent = 'Prueba solicitada. Los avisos se envían con la pestaña en segundo plano.';
    } catch { status.textContent = 'Escritorio no disponible. Revisá los permisos del navegador. El historial sigue activo.'; }
  };
  const dialog = $('access');
  const input = $('accessToken');
  const submit = $('accessSubmit');
  dialog.oncancel = event => event.preventDefault();
  dialog.showModal();
  $('accessForm').onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    $('accessError').textContent = '';
    panelAuth = `Bearer ${input.value.trim()}`;
    input.value = '';
    const nets = await api.get('/api/networks').catch(() => null);
    if (!Array.isArray(nets?.networks)) {
      panelAuth = undefined;
      $('accessError').textContent = nets ? 'Token inválido. Volvé a ingresarlo.' : 'No se pudo conectar al servidor local. Intentá de nuevo.';
      submit.disabled = false;
      input.focus();
      return;
    }
    dialog.close();
    init(nets).catch(() => {
      setStatus('Sin conexión', false);
      mintError('No se pudo iniciar el panel. Comprobá el servidor y recargá la página.');
    });
  };
});
