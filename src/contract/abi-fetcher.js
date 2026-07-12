/**
 * ABIFetcher — Obtiene automáticamente el ABI de un contrato desde el
 * explorer de bloques de cada red soportada. Con caché en memoria (1h),
 * fallback a un ABI de mint por defecto y utilidades de introspección.
 *
 * Uso:
 *   const { ABIFetcher } = require('./src/contract/abi-fetcher');
 *   const fetcher = new ABIFetcher();
 *   const abi = await fetcher.fetchABI('0x...', 1); // Ethereum
 *
 * Redes soportadas (chainId):
 *   1          → Ethereum       (Etherscan)
 *   10         → Optimism       (Optimistic Etherscan)
 *   56         → BSC            (BscScan)
 *   137        → Polygon        (PolygonScan)
 *   143        → Monad          (Monad Explorer)
 *   250        → Fantom         (FtmScan)
 *   8453       → Base           (BaseScan)
 *   42161      → Arbitrum       (ArbiScan)
 *   43114      → Avalanche      (SnowTrace)
 *   1380012617 → Robinhood Chain (ASCII Cats)
 *
 * @module src/contract/abi-fetcher
 */

'use strict';

class ABIFetcher {
  constructor() {
    /** @type {Map<string,{abi:Array,timestamp:number}>} */
    this.cache = new Map(); // "chainId:address_lowercase" => { abi, timestamp }

    this.explorers = {
      // Ethereum
      1: {
        name: 'etherscan',
        url: 'https://api.etherscan.io/api',
        key: process.env.ETHERSCAN_API_KEY
      },
      // Base
      8453: {
        name: 'basescan',
        url: 'https://api.basescan.org/api',
        key: process.env.BASESCAN_API_KEY
      },
      // Monad (cuando tenga explorer)
      143: {
        name: 'monad',
        url: 'https://explorer.monad.xyz/api',
        key: null
      },
      // Robinhood Chain (ASCII Cats)
      1380012617: {
        name: 'robinhood',
        url: 'https://explorer.robinhood.chain/api',
        key: null
      },
      // Polygon
      137: {
        name: 'polygonscan',
        url: 'https://api.polygonscan.com/api',
        key: process.env.POLYGONSCAN_API_KEY
      },
      // Arbitrum
      42161: {
        name: 'arbiscan',
        url: 'https://api.arbiscan.io/api',
        key: process.env.ARBISCAN_API_KEY
      },
      // Optimism
      10: {
        name: 'optimistic',
        url: 'https://api-optimistic.etherscan.io/api',
        key: process.env.OPTIMISTIC_API_KEY
      },
      // BSC
      56: {
        name: 'bscscan',
        url: 'https://api.bscscan.com/api',
        key: process.env.BSCSCAN_API_KEY
      },
      // Avalanche
      43114: {
        name: 'snowtrace',
        url: 'https://api.snowtrace.io/api',
        key: process.env.SNOWTRACE_API_KEY
      },
      // Fantom
      250: {
        name: 'ftmscan',
        url: 'https://api.ftmscan.com/api',
        key: process.env.FTMSCAN_API_KEY
      }
    };

    // TTL de caché: 1 hora
    this.CACHE_TTL_MS = 60 * 60 * 1000;
  }

  /**
   * Obtiene el ABI del contrato desde el explorer de la red.
   * @param {string} contractAddress
   * @param {number} chainId
   * @returns {Promise<Array>} ABI del contrato (parsed).
   */
  async fetchABI(contractAddress, chainId) {
    if (!contractAddress || typeof contractAddress !== 'string') {
      throw new Error('contractAddress inválido');
    }
    const key = `${chainId}:${contractAddress.toLowerCase()}`;

    // Cache por 1 hora
    const cached = this.cache.get(key);
    if (cached && (Date.now() - cached.timestamp) < this.CACHE_TTL_MS) {
      return cached.abi;
    }

    const explorer = this.explorers[chainId];
    if (!explorer) {
      throw new Error(`No hay explorer configurado para chainId ${chainId}`);
    }

    // Intentar obtener del explorer
    let abi = null;

    if (explorer.key) {
      // Explorers con API key (Etherscan, Basescan, etc.)
      abi = await this.fetchFromStandardExplorer(contractAddress, explorer);
    } else {
      // Explorers sin API key o con formato diferente
      abi = await this.fetchFromGenericExplorer(contractAddress, explorer);
    }

    // Si no se pudo obtener, usar fallback
    if (!abi) {
      console.warn(`⚠️  No se pudo obtener ABI de ${explorer.name}, usando default`);
      abi = this.getDefaultMintABI();
    }

    // Guardar en cache
    this.cache.set(key, { abi, timestamp: Date.now() });

    return abi;
  }

  /**
   * Consulta un explorer tipo Etherscan (module=contract&action=getabi&apikey=...).
   * @param {string} address
   * @param {{name:string,url:string,key:string}} explorer
   * @returns {Promise<Array|null>}
   */
  async fetchFromStandardExplorer(address, explorer) {
    try {
      const axios = require('axios');
      const params = {
        module: 'contract',
        action: 'getabi',
        address: address,
        apikey: explorer.key
      };

      const res = await axios.get(explorer.url, { params, timeout: 10000 });

      if (res.data && res.data.status === '1' && res.data.result) {
        return JSON.parse(res.data.result);
      }

      return null;
    } catch (e) {
      console.error(`Error fetching from ${explorer.name}:`, e.message);
      return null;
    }
  }

  /**
   * Para explorers sin API key estándar (Monad, Robinhood, etc.).
   * Intenta primero el patrón Etherscan-like sin apikey, y como
   * fallback rutas REST tipo /contracts/{address}/abi.
   * @param {string} address
   * @param {{name:string,url:string,key:?string}} explorer
   * @returns {Promise<Array|null>}
   */
  async fetchFromGenericExplorer(address, explorer) {
    try {
      const axios = require('axios');

      // Intentar endpoint /api?module=contract&action=getabi
      const res = await axios.get(
        `${explorer.url}?module=contract&action=getabi&address=${address}`,
        {
          timeout: 10000,
          headers: { 'User-Agent': 'Mozilla/5.0' }
        }
      );

      if (res.data && res.data.result) {
        return typeof res.data.result === 'string'
          ? JSON.parse(res.data.result)
          : res.data.result;
      }
    } catch (e) {
      // Fallback: intentar /contracts/${address}/abi o similar
      try {
        const axios = require('axios');
        const res = await axios.get(
          `${explorer.url.replace('/api', '')}/contracts/${address}/abi`,
          { timeout: 10000 }
        );
        if (res.data) return res.data;
      } catch (_) {
        // silencioso
      }
    }

    return null;
  }

  /**
   * ABI por defecto (fallback) con las firmas de mint más comunes.
   * @returns {Array<string>}
   */
  getDefaultMintABI() {
    return [
      'function mint(uint32 qty, uint32 limit, bytes32[] calldata proof, uint256 timestamp, bytes calldata signature) payable external',
      'function mint(uint256 qty, bytes32[] calldata proof) payable external',
      'function mint(uint256 qty) payable external',
      'function mint(bytes32 salt, bytes calldata signature) payable external',
      'function publicMint(uint256 qty) payable external',
      'function mint() payable external',
      'function claim(uint256 qty, bytes32[] calldata proof) payable external',
      'function whitelistMint(uint256 qty, bytes32[] calldata proof) payable external',
      'function mintAllowlist(uint256 qty, bytes32[] calldata proof) payable external',
      // View functions
      'function mintActive() view returns (bool)',
      'function isMintActive() view returns (bool)',
      'function saleIsActive() view returns (bool)',
      'function paused() view returns (bool)',
      'function totalSupply() view returns (uint256)',
      'function maxSupply() view returns (uint256)',
      'function balanceOf(address) view returns (uint256)',
      // Whitelist checks
      'function isWhitelisted(address) view returns (bool)',
      'function whitelisted(address) view returns (bool)',
      'function verifyProof(address, bytes32[]) view returns (bool)',
      'function canMint(address) view returns (bool)'
    ];
  }

  /**
   * Extrae solo las funciones de mint del ABI completo.
   * @param {Array} fullABI
   * @returns {Array}
   */
  extractMintFunctions(fullABI) {
    if (!Array.isArray(fullABI)) return [];
    return fullABI.filter(item =>
      item &&
      item.type === 'function' &&
      typeof item.name === 'string' &&
      (item.name.toLowerCase().includes('mint') ||
       item.name.toLowerCase().includes('claim'))
    );
  }

  /**
   * Verifica si una función específica existe en el ABI.
   * @param {Array} abi
   * @param {string} functionSignature — Ej: "mint(uint256)"
   * @returns {boolean}
   */
  hasFunction(abi, functionSignature) {
    if (!Array.isArray(abi) || !functionSignature) return false;
    const normalized = functionSignature.replace(/\s+/g, ' ').trim();
    return abi.some(item => {
      if (!item || item.type !== 'function') return false;
      const sig = `${item.name}(${(item.inputs || []).map(i => i.type).join(',')})`;
      return normalized.includes(sig);
    });
  }

  /** Vacía la caché en memoria. */
  clearCache() {
    this.cache.clear();
  }

  /**
   * Devuelve estadísticas de la caché.
   * @returns {{size:number, entries:string[]}}
   */
  getCacheStats() {
    return {
      size: this.cache.size,
      entries: Array.from(this.cache.keys())
    };
  }
}

module.exports = { ABIFetcher };
