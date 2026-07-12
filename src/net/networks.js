/**
 * Configuración de redes centralizada
 * ------------------------------------
 * ChainIDs verificados en chainlist.org.
 * Cada red tiene su propio gas por defecto ajustado a costo real (2025).
 * `defaultRpc` es público — sobrescribir con RPC propio en producción.
 */

'use strict';

const NETWORKS = {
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
    currency: 'MATIC',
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
    name: 'Custom Network',
    currency: 'ETH',
    chainId: 0,
    defaultRpc: '',
    wsRpc: null,
    explorer: '',
    dot: '#00ff88',
    gas: { gasLimit: 250000, maxPriorityFeePerGas: '1', maxFeePerGas: '10' }
  }
};

function getNetwork(key) {
  return NETWORKS[key] || null;
}

function listNetworks() {
  return Object.values(NETWORKS).map(n => ({
    key: n.key,
    name: n.name,
    currency: n.currency,
    chainId: n.chainId,
    defaultRpc: n.defaultRpc,
    explorer: n.explorer,
    dot: n.dot
  }));
}

module.exports = { NETWORKS, getNetwork, listNetworks };
