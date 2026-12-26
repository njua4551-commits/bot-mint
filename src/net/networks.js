/**
 * Configuración de redes centralizada
 * ------------------------------------
 * ChainIDs verificados en chainlist.org.
 * Cada red tiene su propio gas por defecto ajustado a costo real (2025).
 * `defaultRpc` es público — sobrescribir con RPC propio en producción.
 */

'use strict';

const NETWORKS = {
  'monad-testnet': {
    key: 'monad-testnet',
    name: 'Monad Testnet',
    currency: 'MON',
    chainId: 10143,
    defaultRpc: 'https://testnet-rpc.monad.xyz',
    wsRpc: null,
    explorer: 'https://testnet.monadscan.com',
    dot: '#836ef9',
    gas: { gasLimit: 350000, maxPriorityFeePerGas: '2', maxFeePerGas: '250' }
  },
  monad: {
    key: 'monad',
    name: 'Monad Mainnet',
    currency: 'MON',
    chainId: 143, // Oficial Monad
    defaultRpc: process.env.MONAD_RPC || 'https://rpc.monad.xyz',
    wsRpc: process.env.MONAD_WS || null,
    explorer: 'https://monadvision.com',
    dot: '#836ef9',
    gas: { gasLimit: 350000, maxPriorityFeePerGas: '2', maxFeePerGas: '50' }
  },
  base: {
    key: 'base',
    name: 'Base Mainnet',
    currency: 'ETH',
    chainId: 8453,
    defaultRpc: process.env.BASE_RPC || 'https://mainnet.base.org',
    wsRpc: process.env.BASE_WS || null,
    explorer: 'https://basescan.org',
    dot: '#2d6bff',
    gas: { gasLimit: 220000, maxPriorityFeePerGas: '0.2', maxFeePerGas: '2' }
  },
  ethereum: {
    key: 'ethereum',
    name: 'Ethereum Mainnet',
    currency: 'ETH',
    chainId: 1,
    defaultRpc: process.env.ETHEREUM_RPC || 'https://eth.llamarpc.com',
    wsRpc: process.env.ETHEREUM_WS || null,
    explorer: 'https://etherscan.io',
    dot: '#7d90e8',
    gas: { gasLimit: 300000, maxPriorityFeePerGas: '1', maxFeePerGas: '30' }
  },
  arbitrum: {
    key: 'arbitrum',
    name: 'Arbitrum One',
    currency: 'ETH',
    chainId: 42161,
    defaultRpc: process.env.ARBITRUM_RPC || 'https://arb1.arbitrum.io/rpc',
    wsRpc: process.env.ARBITRUM_WS || null,
    explorer: 'https://arbiscan.io',
    dot: '#28a0f0',
    gas: { gasLimit: 300000, maxPriorityFeePerGas: '0.1', maxFeePerGas: '1' }
  },
  optimism: {
    key: 'optimism',
    name: 'Optimism',
    currency: 'ETH',
    chainId: 10,
    defaultRpc: process.env.OPTIMISM_RPC || 'https://mainnet.optimism.io',
    wsRpc: process.env.OPTIMISM_WS || null,
    explorer: 'https://optimistic.etherscan.io',
    dot: '#ff0420',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '0.1', maxFeePerGas: '1' }
  },
  bsc: {
    key: 'bsc',
    name: 'BNB Chain',
    currency: 'BNB',
    chainId: 56,
    defaultRpc: process.env.BSC_RPC || 'https://bsc-dataseed.binance.org',
    wsRpc: process.env.BSC_WS || null,
    explorer: 'https://bscscan.com',
    dot: '#f3ba2f',
    gas: { gasLimit: 200000, maxPriorityFeePerGas: '5', maxFeePerGas: '10' }
  },
  polygon: {
    key: 'polygon',
    name: 'Polygon',
    currency: 'POL',
    chainId: 137,
    defaultRpc: process.env.POLYGON_RPC || 'https://polygon-rpc.com',
    wsRpc: process.env.POLYGON_WS || null,
    explorer: 'https://polygonscan.com',
    dot: '#8247e5',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '30', maxFeePerGas: '100' }
  },
  avalanche: {
    key: 'avalanche',
    name: 'Avalanche C-Chain',
    currency: 'AVAX',
    chainId: 43114,
    defaultRpc: process.env.AVALANCHE_RPC || 'https://api.avax.network/ext/bc/C/rpc',
    wsRpc: process.env.AVALANCHE_WS || null,
    explorer: 'https://snowtrace.io',
    dot: '#e84142',
    gas: { gasLimit: 200000, maxPriorityFeePerGas: '1', maxFeePerGas: '10' }
  },
  robinhood: {
    key: 'robinhood',
    name: 'Robinhood Chain',
    currency: 'ETH',
    chainId: 4663,
    defaultRpc: process.env.ROBINHOOD_RPC || 'https://rpc.mainnet.chain.robinhood.com',
    wsRpc: process.env.ROBINHOOD_WS || null,
    explorer: 'https://explorer.chain.robinhood.com',
    dot: '#00d26a',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '0.1', maxFeePerGas: '2' }
  },
  blast: {
    key: 'blast',
    name: 'Blast',
    currency: 'ETH',
    chainId: 81457,
    defaultRpc: process.env.BLAST_RPC || 'https://rpc.blast.io',
    wsRpc: process.env.BLAST_WS || null,
    explorer: 'https://blastscan.io',
    dot: '#fcfc03',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '1', maxFeePerGas: '10' }
  },
  scroll: {
    key: 'scroll',
    name: 'Scroll',
    currency: 'ETH',
    chainId: 534352,
    defaultRpc: process.env.SCROLL_RPC || 'https://rpc.scroll.io',
    wsRpc: process.env.SCROLL_WS || null,
    explorer: 'https://scrollscan.com',
    dot: '#e1d6d6',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '0.5', maxFeePerGas: '5' }
  },
  custom: {
    key: 'custom',
    name: 'Otra red EVM',
    currency: null,
    chainId: null,
    defaultRpc: '',
    wsRpc: null,
    explorer: '',
    dot: '#00ff88',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '1', maxFeePerGas: '10' }
  }
};

// Test networks inherit only the fee ceilings, never a mainnet RPC or WS.
for (const [key, name, base, chainId, defaultRpc, explorer] of [
  ['sepolia', 'Ethereum Sepolia', 'ethereum', 11155111, 'https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.etherscan.io'],
  ['base-sepolia', 'Base Sepolia', 'base', 84532, 'https://sepolia.base.org', 'https://sepolia.basescan.org'],
  ['arb-sepolia', 'Arbitrum Sepolia', 'arbitrum', 421614, 'https://sepolia-rollup.arbitrum.io/rpc', 'https://sepolia.arbiscan.io'],
  ['op-sepolia', 'OP Sepolia', 'optimism', 11155420, 'https://sepolia.optimism.io', 'https://sepolia-optimism.etherscan.io'],
  ['amoy', 'Polygon Amoy', 'polygon', 80002, 'https://rpc-amoy.polygon.technology', 'https://amoy.polygonscan.com'],
  ['fuji', 'Avalanche Fuji', 'avalanche', 43113, 'https://api.avax-test.network/ext/bc/C/rpc', 'https://testnet.snowtrace.io']
]) {
  const { currency, dot, gas } = NETWORKS[base];
  NETWORKS[key] = { key, name, currency, chainId, defaultRpc, explorer, wsRpc: null, dot, gas: { ...gas } };
}

function getNetwork(key) {
  return typeof key === 'string' && Object.hasOwn(NETWORKS, key) ? NETWORKS[key] : null;
}

function resolveNetwork(key, { chainId, currency, rpc } = {}) {
  const preset = getNetwork(key);
  if (!preset) throw new Error('Red desconocida');
  if (rpc != null) {
    let url;
    try {
      if (typeof rpc !== 'string' || rpc.length > 2048) throw new Error();
      url = new URL(rpc);
    } catch { throw new Error('Indicá una URL de RPC válida'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.hash ||
        !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
      throw new Error('Usá un RPC HTTPS sin credenciales de usuario. HTTP solo en localhost');
    }
  }
  if (key !== 'custom') {
    if (chainId != null && chainId !== preset.chainId) throw new Error('Chain ID distinto de la red elegida');
    return { ...preset, defaultRpc: rpc ?? preset.defaultRpc, wsRpc: rpc ? null : preset.wsRpc };
  }
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('Chain ID inválido');
  const existing = Object.values(NETWORKS).find(n => n.chainId === chainId);
  if (existing) throw new Error(`Elegí ${existing.name} en la lista y usá tu RPC allí`);
  if (!rpc) throw new Error('La red personalizada requiere RPC');
  if (typeof currency !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{0,11}$/.test(currency)) {
    throw new Error('Indicá el símbolo de la moneda nativa, por ejemplo ETH');
  }
  return { ...preset, name: `EVM ${chainId}`, chainId, currency: currency.toUpperCase(), defaultRpc: rpc };
}

function listNetworks() {
  return [...Object.values(NETWORKS).filter(n => n.key !== 'custom'), NETWORKS.custom].map(n => ({
    key: n.key,
    name: n.name,
    currency: n.currency,
    chainId: n.chainId,
    explorer: n.explorer,
    dot: n.dot
  }));
}

module.exports = { NETWORKS, getNetwork, resolveNetwork, listNetworks };
