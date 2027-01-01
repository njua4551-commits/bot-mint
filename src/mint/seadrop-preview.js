'use strict';

const { ethers } = require('ethers');
const { priceLimit } = require('./validation');

// SeaDrop v1 standard deployment (OpenSea docs/Deployments.md). No custom targets.
const router = ethers.getAddress('0x00005ea00ac477b1030ce78506496e8c2de24bf5');
const networks = new Set([1, 8453, 137, 42161, 143]);
const hashes = {
  1:'0x7200e8ad8178b88c4f40b7562834b163c961cac853dac50d209c82e27775f981',
  8453:'0x2151e8d092f04e5cf00576bf5e6b92a0fc15b0013dc8c08b68934048d39ac1fc',
  137:'0xcb2a406d44c25a098c60be5f43f79f55336b84d80ef5ef0aba9257716c5351cb',
  42161:'0x31b4de781cfbbd8c5e3b7f8f84d699f8a731d33856be5ad8e82e51141175b373',
  143:'0x5c7f0ca930487899cecaea742e20bb3d4d1359b8b51115f43c75f64746f14e8f'
};
const iface = new ethers.Interface([
  'function getPublicDrop(address) view returns ((uint80,uint48,uint48,uint16,uint16,bool))',
  'function getAllowListMerkleRoot(address) view returns (bytes32)',
  'function getSigners(address) view returns (address[])',
  'function getTokenGatedAllowedTokens(address) view returns (address[])',
  'function getAllowedFeeRecipients(address) view returns (address[])',
  'function mintPublic(address,address,address,uint256) payable'
]);

async function inspect(collection, params, chainId) {
  if ((params.preview !== true && params.publicDrop !== true) || params.testOnly || !networks.has(chainId) ||
      params.mintPageUrl || params.perWalletData || params.proof?.length ||
      (params.signature && params.signature !== '0x') || params.limit || params.timestamp) {
    throw new Error('SeaDrop: autorizá la fase pública por contrato en una red admitida, sin credenciales');
  }
  const provider = collection.runner;
  const code = await provider.getCode(router);
  if (!ethers.isHexString(code, true) || code === '0x') throw new Error('SeaDrop: distribuidor sin código');
  if (!params.preview && ethers.keccak256(code) !== hashes[chainId]) throw new Error('SeaDrop: código de distribuidor desconocido');
  const api = new ethers.Contract(router, iface, provider);
  const nft = collection.target;
  const [root, signers, tokens, sale, fees, block] = await Promise.all([
    api.getAllowListMerkleRoot(nft), api.getSigners(nft), api.getTokenGatedAllowedTokens(nft),
    api.getPublicDrop(nft), api.getAllowedFeeRecipients(nft), provider.getBlock('latest')
  ]);
  const routes = [];
  if (root !== ethers.ZeroHash) routes.push('lista Merkle');
  if (signers.length) routes.push('firma oficial');
  if (tokens.length) routes.push('tenencia de NFT');
  if (routes.length) throw new Error(`SeaDrop: acceso configurado por ${routes.join(', ')}. No se elige la vía pública automáticamente`);
  const [price, start, end, limit, bps, restricted] = sale;
  if (!Number.isSafeInteger(block?.timestamp) || start > block.timestamp || end < block.timestamp ||
      !limit || !end) throw new Error('Venta cerrada o sin fase pública verificable en SeaDrop');
  if (price > priceLimit(params.price)) throw new Error('Precio SeaDrop superior al máximo autorizado');
  if (fees.length !== 1 || fees[0] === ethers.ZeroAddress || bps > 10000n) {
    throw new Error('SeaDrop: destinatario de comisión ambiguo o inválido');
  }
  return { seaDrop: true, chainId, price, start, end, limit, bps, restricted,
    recipient: fees[0], codeHash: ethers.keccak256(code) };
}

async function verify(collection, address, quantity, phase) {
  const [used, total, max] = await collection.getMintStats(address);
  if (used + BigInt(quantity) > phase.limit) throw new Error('Cupo de la wallet insuficiente');
  if (total + BigInt(quantity) > max) throw new Error('Suministro insuficiente');
}

async function simulate(collection, address, quantity, params, phase) {
  const current = await inspect(collection, params, phase.chainId);
  if (Object.keys(current).some(k => current[k] !== phase[k])) throw new Error('Cambió la fase de SeaDrop');
  const data = iface.encodeFunctionData('mintPublic', [collection.target, phase.recipient, ethers.ZeroAddress, quantity]);
  const value = phase.price * BigInt(quantity);
  try {
    await collection.runner.call({ from: address, to: router, data, value });
  } catch (err) {
    throw new Error(err.code === 'CALL_EXCEPTION' ? 'Simulación revertida en SeaDrop' : 'Consulta RPC de SeaDrop fallida');
  }
  return { ok: true, method: 'SeaDrop mintPublic', to: router, data, value };
}

module.exports = { inspect, verify, simulate };
