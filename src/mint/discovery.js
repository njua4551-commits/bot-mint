'use strict';

const { Interface, Contract, getAddress, id, ZeroHash } = require('ethers');
const { phaseKey } = require('./drop-preview');
const transfer = id('Transfer(address,address,uint256)');
const { DEFAULT_MINT_ABI } = require('./mint-engine');
const { validateQuantity } = require('./validation');

const events = new Interface(['event SaleStatusChanged(bool active)']);
const topic = events.getEvent('SaleStatusChanged').topicHash;

// Events are hints, not authorization. Re-read code and current sale state on the
// same provider. Never pass an event, a wallet or a signer to the executor.
async function discover(engine, quantity = 1) {
  validateQuantity(quantity);
  const chainId = await engine.verifyProviderNetwork();
  const strict = chainId === 10143;
  const provider = engine.provider;
  const toBlock = await provider.getBlockNumber();
  if (!Number.isSafeInteger(toBlock) || toBlock < 0) throw new Error('Bloque inválido');
  const fromBlock = Math.max(0, toBlock - (strict ? 99 : 9));
  const logs = await provider.getLogs({ fromBlock, toBlock, topics: [topic] });
  if (!strict) logs.push(...await provider.getLogs({ fromBlock, toBlock, topics:[transfer, ZeroHash] }));
  const latest = new Map();
  for (const log of logs) {
    if (log.removed || log.blockNumber < fromBlock || log.blockNumber > toBlock ||
        !Number.isSafeInteger(log.blockNumber)) continue;
    try {
      const mint = !strict && log.topics?.length === 4 && log.topics[0] === transfer &&
        log.topics[1] === ZeroHash && log.data === '0x';
      if (!mint && log.topics?.length !== 1) continue;
      const active = mint || events.parseLog(log).args.active;
      const address = getAddress(log.address);
      const old = latest.get(address);
      if (!old || log.blockNumber > old.block ||
          (log.blockNumber === old.block && log.index >= old.index)) {
        latest.set(address, { address, block: log.blockNumber, index: log.index, active });
      }
    } catch { /* A third party can emit malformed data under the same topic. */ }
  }
  const candidates = [...latest.values()].filter(x => x.active).sort((a, b) => b.block - a.block);
  const matches = [];
  let unverified = 0;
  for (const { address, block } of candidates.slice(0, 10)) {
    try {
      await engine.validateContractAddress(address, strict);
      const contract = new Contract(address, DEFAULT_MINT_ABI, provider);
      if (!strict) {
        await engine.verifyCollection(contract);
        const params = { preview:true, price:'100000000000000000000' };
        const price = await engine.readPrice(contract, params);
        const phase = params[phaseKey];
        const status = phase || await engine.checkMintAvailability(contract, quantity, false);
        if ((!phase && !status.available) || status.remaining == null ||
            BigInt(status.remaining) < BigInt(quantity) || (phase && phase.limit < BigInt(quantity))) continue;
        matches.push({address,block,remaining:String(status.remaining),unitWei:String(price)});
        continue;
      }
      const status = await engine.checkMintAvailability(contract, quantity, true);
      if (!status.available || BigInt(quantity) > await contract.maxPerWallet()) continue;
      matches.push({ address, block, remaining: status.remaining, unitWei: String(await contract.mintPrice()) });
    } catch { unverified++; }
  }
  if (await engine.verifyProviderNetwork() !== chainId) throw new Error('La red cambió');
  return { chainId, fromBlock, toBlock, matches, unverified, truncated: candidates.length > 10 };
}

module.exports = { discover };
