'use strict';

const { resolveNetwork } = require('./networks');

// Only compare public defaults if the operator has not specified a private endpoint.
const alternatives = new Map([
  ['https://eth.llamarpc.com', 'https://ethereum-rpc.publicnode.com'],
  ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
  ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
  ['https://mainnet.optimism.io', 'https://optimism-rpc.publicnode.com'],
  ['https://polygon-rpc.com', 'https://polygon-bor-rpc.publicnode.com']
]);

async function selectRpc(net, options, makeProvider, timeout) {
  const second = options?.backupRpc
    ? resolveNetwork(net.key, { ...options, rpc: options.backupRpc }).defaultRpc
    : !options?.rpc && net.key !== 'custom' && alternatives.get(net.defaultRpc);
  const urls = [...new Set([net.defaultRpc, second].filter(Boolean))];
  const results = await Promise.all(urls.map(async (rpc, index) => {
    let provider;
    try {
      provider = makeProvider(rpc, net.chainId);
      const check = async () => {
        const network = await provider.getNetwork();
        if (Number(network.chainId) !== net.chainId) throw new Error();
        const start = performance.now();
        const block = await provider.getBlockNumber();
        if (!Number.isSafeInteger(block) || block < 0) throw new Error();
        return { provider, network, block, index, ms: Math.round(performance.now() - start) };
      };
      return await timeout(check(), 8000, 'RPC');
    } catch { provider?.destroy?.(); return null; }
  }));
  const valid = results.filter(Boolean);
  if (!valid.length) throw new Error(`No se pudo verificar el RPC para Chain ID ${net.chainId}`);
  const head = Math.max(...valid.map(r => r.block));
  const best = valid.filter(r => head - r.block <= 1).sort((a, b) => a.ms - b.ms)[0];
  for (const entry of valid) if (entry !== best) entry.provider.destroy();
  return { ...best, count: urls.length };
}

module.exports = { selectRpc };
