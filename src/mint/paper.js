'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getAddress, isHexString } = require('ethers');
const { priceLimit, validateQuantity } = require('./validation');

// Never write raw RPC exceptions: they may include a URL, calldata or credentials.
const reasons = [
  [/código del contrato cambió/i, 'Cambió el código del contrato durante la operación'],
  [/Fuera de la lista/, 'Fuera de la lista'],
  [/Cupo de la (wallet|lista)/, 'Cupo insuficiente'],
  [/Falta la prueba/, 'Falta la prueba o firma oficial de la wallet'],
  [/Prueba Merkle con formato/, 'Formato de prueba Merkle inválido'],
  [/Prueba rechazada/, 'El contrato rechazó la prueba de esta wallet'],
  [/Mint no permitido ahora/, 'Mint no permitido ahora'],
  [/No se pudo consultar el acceso/, 'No se pudo consultar el acceso de la wallet'],
  [/SeaDrop: acceso configurado/, 'SeaDrop: revisá las vías de acceso privadas en el registro'],
  [/SeaDrop: destinatario/, 'SeaDrop: comisión o destinatario sin verificar'],
  [/SeaDrop: solo simulación/, 'SeaDrop: solo simulación pública por contrato'],
  [/SeaDrop: distribuidor/, 'SeaDrop: distribuidor sin código'],
  [/fases de claim/, 'Se requieren las condiciones de la fase de claim'],
  [/Cambió la fase/, 'Cambió la fase o el suministro; repetí la simulación'],
  [/claim: solo moneda nativa/, 'La fase exige otra moneda; no se autorizan tokens'],
  [/credencial.*claim/i, 'Credencial incompatible con la fase de claim'],
  [/Suministro insuficiente/, 'Suministro insuficiente'],
  [/Venta cerrada/, 'Venta cerrada'],
  [/En pausa/, 'Venta en pausa'],
  [/Saldo insuficiente/, 'Saldo insuficiente para precio y gas'],
  [/Simulación revertida/, 'El contrato rechazó la simulación'],
  [/Precio .*superior|precio cambió/i, 'Precio superior al límite o modificado'],
  [/Código no coincide|no hay bytecode/i, 'Código de contrato no reconocido'],
  [/interfaz ERC-721/, 'El contrato no acredita compatibilidad ERC-721'],
  [/Discordancia de red/, 'La red del proveedor no coincide'],
  [/gas/i, 'Gas fuera de límites o sin verificar'],
  [/Detenido/, 'Vigilancia detenida'],
  [/Tiempo de espera/, 'Tiempo de espera agotado'],
  [/Autorización sin verificar/, 'Autorización sin verificar']
];
function reason(error) {
  return reasons.find(([pattern]) => pattern.test(error))?.[1] || 'No se pudo verificar la operación';
}

// A scenario uses the net proceeds per NFT after selling expenses, never a live
// market quote. All costs below apply only to the successfully simulated subset.
function scenario(report, netSale) {
  if (!report.nfts || netSale == null || netSale === '') return null;
  const net = priceLimit(netSale);
  const cost = BigInt(report.maxTotalWei);
  const margin = net * BigInt(report.nfts) - cost;
  // Only count completed sales. Unsold NFTs contribute no cash.
  const minSold = cost === 0n ? 0 : margin < 0n ? null : Number((cost + net - 1n) / net);
  return { saleWei: String(net), marginWei: String(margin), minSold };
}

function accessHint(result) {
  if (result.pending?.length) return 'pending';
  if (result.stopped || result.recovered) return null;
  if (result.error?.startsWith('SeaDrop: acceso configurado')) return 'seadrop-private';
  if (result.error) return 'unknown';
  const skipped = result.skipped || [];
  if (skipped.some(r => r.code === 'INVALID_PROOF' || /prueba Merkle|Prueba rechazada/i.test(r.reason))) return 'merkle';
  if (skipped.some(r => r.code === 'MISSING_ACCESS')) return 'credential';
  if (skipped.some(r => r.code === 'QUOTA')) return 'quota';
  if (skipped.some(r => r.code === 'DENIED')) return 'denied';
  if (result.sale?.startsWith('SeaDrop público')) return 'seadrop';
  if (result.sale?.startsWith('Fase de claim')) return 'thirdweb';
  if (result.errors?.length || skipped.some(r => r.code === 'UNVERIFIED')) return 'unknown';
  return result.simulated?.length ? 'direct' : null;
}

function assess({ chainId, currency, contract, quantity, mode, budget, netSale }, result) {
  validateQuantity(quantity);
  const rows = [];
  let value = 0n, gas = 0n, estimated = 0n;
  const add = (address, status, detail, costs = {}) => {
    const a = getAddress(address);
    rows.push({ wallet: `${a.slice(0, 6)}…${a.slice(-4)}`, status, detail, ...costs });
  };
  for (const r of result.simulated || []) {
    value += BigInt(r.valueWei);
    gas += BigInt(r.maxGasWei);
    estimated += BigInt(r.estimatedGasWei);
    add(r.address, 'ok', 'Simulación correcta', { valueWei: r.valueWei, maxGasWei: r.maxGasWei });
  }
  for (const a of result.eligible || []) add(a, 'wait', 'Con permiso y cupo; sin simulación');
  for (const r of result.skipped || []) add(r.address, 'skip', reason(r.reason));
  for (const r of result.errors || []) add(r.address, 'error', reason(r.error));
  for (const r of result.pending || []) add(r.address, 'pending', 'Intento anterior pendiente');
  const nfts = (result.simulated?.length || 0) * quantity;
  const perNft = total => nfts ? String((total + BigInt(nfts - 1)) / BigInt(nfts)) : null;
  const limit = budget == null || budget === '' ? null : priceLimit(budget);
  const overBudget = limit !== null && value + gas > limit;
  const blockers = [];
  if (result.error || result.reason) blockers.push(reason(result.error || result.reason));
  if (result.stopped) blockers.push('Operación detenida');
  if (result.recovered) blockers.push('Solo conciliación de un intento anterior');
  if (overBudget) blockers.push('Supera el presupuesto con gas');
  if (!nfts && !blockers.length) blockers.push('Ninguna wallet completó la simulación');
  const known = chainId === 10143 && result.profileVerified === true;
  const report = {
    hint: accessHint(result),
    id: randomUUID(), at: new Date().toISOString(), chainId, currency, mode, quantity,
    contract: isHexString(contract, 20) ? getAddress(contract) : null,
    risk: blockers.length ? 'blocked' : !known || rows.some(r => r.status !== 'ok') ? 'review' : 'simulated',
    checks: [
      known ? 'Código de WhitelistTestNFT reconocido en Monad Testnet' : 'Perfil de contrato sin verificar',
      ...(known ? ['El propietario puede pausar, cambiar la lista y cerrar la venta.']
        : ['El máximo incluye el gas de ejecución. La red puede cobrar cargos adicionales.']),
      ...(result.sale ? [result.sale] : []),
      ...blockers
    ],
    rows, nfts, valueWei: String(value), estimatedGasWei: String(estimated),
    maxGasWei: String(gas), maxTotalWei: String(value + gas), budgetWei: limit?.toString() ?? null,
    estimatedTotalWei: String(value + estimated),
    estimatedPerNftWei: perNft(value + estimated),
    breakEvenWei: perNft(value + gas)
  };
  report.scenario = scenario(report, netSale);
  return report;
}

class PaperHistory {
  constructor(dir = path.resolve(__dirname, '../../.mint-paper')) {
    this.dir = dir;
    this.file = path.join(dir, 'history.json');
  }

  list() {
    try {
      const records = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(records)) throw new Error();
      return records;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw new Error('Historial ilegible; no se sobrescribió');
    }
  }

  save(report) {
    const recent = this.list().slice(0, 99);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = path.join(this.dir, `${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify([report, ...recent]), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, this.file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
}

module.exports = { assess, scenario, PaperHistory };
