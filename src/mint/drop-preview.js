'use strict';

const { ethers } = require('ethers');
const { priceLimit } = require('./validation');

const phaseKey = Symbol('dropPreview');
const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const proofType = '(bytes32[],uint256,uint256,address)';
const abi = [
  'function getClaimConditionById(uint256) view returns ((uint256 startTimestamp,uint256 maxClaimableSupply,uint256 supplyClaimed,uint256 quantityLimitPerWallet,bytes32 merkleRoot,uint256 pricePerToken,address currency,string metadata))',
  `function verifyClaim(uint256,address,uint256,address,uint256,${proofType}) view returns (bool)`,
  `function claim(address,uint256,address,uint256,${proofType},bytes) payable`
];

async function phase(contract, id, params) {
  if ((params.preview !== true && params.publicDrop !== true) || params.testOnly || params.mintPageUrl) {
    throw new Error('Colección con fases de claim: autorizá el mint público directo por contrato');
  }
  const c = await contract.getClaimConditionById(id);
  if (!params.preview && (c.merkleRoot !== ethers.ZeroHash || params.perWalletData)) {
    throw new Error('claim privado: solo simulación');
  }
  if (c.currency.toLowerCase() !== native) throw new Error('claim: solo moneda nativa, sin aprobaciones ERC-20');
  if (c.pricePerToken > priceLimit(params.price)) throw new Error('Precio de fase superior al máximo autorizado');
  return { id, price: c.pricePerToken, root: c.merkleRoot, limit: c.quantityLimitPerWallet,
    remaining: c.maxClaimableSupply - c.supplyClaimed, start: c.startTimestamp };
}

async function unchanged(contract, params) {
  const expected = params[phaseKey];
  const current = await phase(contract, await contract.getActiveClaimConditionId(), params);
  if (Object.keys(expected).some(key => current[key] !== expected[key])) {
    throw new Error('Cambió la fase, precio o suministro de claim; repetí la simulación');
  }
}

async function verify(contract, address, params, quantity) {
  const { id, price, root, limit, remaining } = params[phaseKey];
  const restricted = root !== ethers.ZeroHash;
  const proof = params.proof ?? [];
  if ((!params.preview && (params.publicDrop !== true || restricted)) || params.accessFailed || params.missingAccess ||
      (params.signature && params.signature !== '0x')) throw new Error('Credencial no compatible con claim');
  if (!Array.isArray(proof) || proof.length > 64 || !proof.every(x => typeof x === 'string' && ethers.isHexString(x, 32))) {
    throw new Error('Prueba Merkle con formato inválido');
  }
  if (restricted && !proof.length) throw new Error('Falta la prueba Merkle oficial de esta wallet');
  const quota = params.limit ?? 0;
  if (!Number.isSafeInteger(quota) || quota < 0 || (!restricted && (proof.length || quota))) {
    throw new Error('La credencial no corresponde a la fase de claim');
  }
  if (remaining < BigInt(quantity)) throw new Error('Suministro insuficiente');
  if ((quota ? BigInt(quota) : limit) < BigInt(quantity)) throw new Error('Cupo de la wallet insuficiente');
  // Only inherit the phase price/currency. Never guess a discount or switch to public terms.
  const witness = [proof, quota, ethers.MaxUint256, ethers.ZeroAddress];
  const args = [address, quantity, native, price, witness];
  let override;
  try {
    override = await contract.verifyClaim(id, ...args, { from: address });
  } catch (error) {
    throw new Error(error.code === 'CALL_EXCEPTION' ? 'Mint no permitido ahora por la fase de claim' :
      'No se pudo consultar el acceso de esta wallet');
  }
  if (override !== restricted) throw new Error('Prueba rechazada para esta wallet');
  return { args: [...args, '0x'], value: price * BigInt(quantity) };
}

async function simulate(contract, address, params, checked) {
  await unchanged(contract, params);
  const data = contract.interface.encodeFunctionData('claim(address,uint256,address,uint256,(bytes32[],uint256,uint256,address),bytes)', checked.args);
  try {
    await contract.runner.call({ to: contract.target, from: address, data, value: checked.value });
  } catch (error) {
    throw new Error(error.code === 'CALL_EXCEPTION' ? 'Simulación revertida en claim' : 'Consulta RPC de claim fallida');
  }
  await unchanged(contract, params);
  return { ok: true, method: 'claim', data, value: checked.value };
}

module.exports = { abi, phaseKey, phase, verify, simulate };
