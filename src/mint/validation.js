'use strict';

const { getAddress, getBytes, isHexString, keccak256, parseEther, ZeroAddress, id, zeroPadValue } = require('ethers');
const profile = require('./testnet-profile.json');

function validateQuantity(quantity) {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
    throw new Error('quantity debe ser un entero positivo entre 1 y 100');
  }
  return quantity;
}

function priceLimit(price) {
  if (price == null || price === '' || price === 0) return 0n;
  if (typeof price !== 'string' || !/^\d+(?:\.\d{1,18})?$/.test(price)) {
    throw new Error('Precio máximo inválido: usá texto decimal, hasta 18 decimales');
  }
  return parseEther(price);
}

function previewWallets(addresses, { chainId, preview, url }, provider) {
  if (preview !== true || !Number.isSafeInteger(chainId) || chainId < 1 || url) {
    throw new Error('Las direcciones públicas solo sirven para simular por contrato en una red EVM conectada');
  }
  if (!Array.isArray(addresses) || !addresses.length || addresses.length > 100) {
    throw new Error('Indicá de 1 a 100 direcciones públicas');
  }
  const seen = new Set();
  return addresses.map(raw => {
    if (typeof raw !== 'string' || !isHexString(raw, 20)) throw new Error('Dirección pública inválida');
    const address = getAddress(raw);
    if (address === ZeroAddress || seen.has(address)) throw new Error('Dirección cero o repetida');
    seen.add(address);
    return { address, wallet: { address, provider } };
  });
}

function verifyTestContract(chainId, code) {
  if (chainId !== 10143) throw new Error('AUTOPILOT por contrato requiere Monad Testnet (10143)');
  const bytes = getBytes(code);
  // Only constructor-patched immutable words may differ from the local build.
  for (const start of profile.slots) bytes.fill(0, start, start + 32);
  if (bytes.length !== profile.size || keccak256(bytes) !== profile.hash) {
    throw new Error('El código no coincide con WhitelistTestNFT');
  }
}

function mintedTokens(receipt, { address, contract, quantity }) {
  const topics = [id('Transfer(address,address,uint256)'), zeroPadValue(ZeroAddress, 32),
    zeroPadValue(address, 32).toLowerCase()];
  const tokens = new Set();
  for (const log of receipt.logs || []) {
    if (!log.removed && log.address.toLowerCase() === contract.toLowerCase() && log.topics.length === 4 &&
        isHexString(log.topics[3], 32) && topics.every((t, i) => log.topics[i].toLowerCase() === t)) {
      tokens.add(log.topics[3].toLowerCase());
    }
  }
  return tokens.size === quantity ? [...tokens] : [];
}

module.exports = { validateQuantity, priceLimit, verifyTestContract, mintedTokens, previewWallets };
