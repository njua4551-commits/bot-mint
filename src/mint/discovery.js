'use strict';

const { Interface, Contract, getAddress } = require('ethers');
const { DEFAULT_MINT_ABI } = require('./mint-engine');
const { validateQuantity } = require('./validation');

const events = new Interface(['event SaleStatusChanged(bool active)']);
const topic = events.getEvent('SaleStatusChanged').topicHash;

// Events are hints, not authorization. Re-read code and current sale state on the
// same provider. Never pass an event, a wallet or a signer to the executor.
async function discover(engine, quantity = 1) {
  validateQuantity(quantity);
  if (await engine.verifyProviderNetwork() !== 10143) throw new Error('El radar requiere Monad Testnet');
  const provider = engine.provider;
  const toBlock = await provider.getBlockNumber();
  if (!Number.isSafeInteger(toBlock) || toBlock < 0) throw new Error('Bloque inválido');
  const fromBlock = Math.max(0, toBlock - 99);
  const logs = await provider.getLogs({ fromBlock, toBlock, topics: [topic] });
  const latest = new Map();
  for (const log of logs) {
    if (log.removed || log.blockNumber < fromBlock || log.blockNumber > toBlock ||
        !Number.isSafeInteger(log.blockNumber) || log.topics?.length !== 1) continue;
    try {
      const event = events.parseLog(log);
      const address = getAddress(log.address);
      const old = latest.get(address);
      if (!old || log.blockNumber > old.block ||
          (log.blockNumber === old.block && log.index >= old.index)) {
        latest.set(address, { address, block: log.blockNumber, index: log.index, active: event.args.active });
      }
    } catch { /* A third party can emit malformed data under the same topic. */ }
  }
  const candidates = [...latest.values()].filter(x => x.active).sort((a, b) => b.block - a.block);
  const matches = [];
  let unverified = 0;
  for (const { address, block } of candidates.slice(0, 10)) {
    try {
      await engine.validateContractAddress(address, true);
      const contract = new Contract(address, DEFAULT_MINT_ABI, provider);
      const status = await engine.checkMintAvailability(contract, quantity, true);
      if (!status.available || BigInt(quantity) > await contract.maxPerWallet()) continue;
      matches.push({ address, block, remaining: status.remaining, unitWei: String(await contract.mintPrice()) });
    } catch { unverified++; }
  }
  await engine.verifyProviderNetwork();
  return { chainId: 10143, fromBlock, toBlock, matches, unverified, truncated: candidates.length > 10 };
}

module.exports = { discover };
