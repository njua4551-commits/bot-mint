/**
 * OpenSea Enhanced API — v3.1 (FIX Robinhood + free mints)
 * -------------------------------------------------------
 * • Migrado de v1 (deprecado) a v2 para /collections/{slug}
 *   (endpoint público, funciona incluso SIN API key).
 * • Devuelve `chain` normalizado (robinhood, ethereum, base, ...)
 *   para que el server pueda reconectar al provider correcto.
 * • Rechaza contratos 0x0000...0000 explícitamente.
 * • Soporta colecciones "free mint" (sin órdenes Seaport pero contrato válido).
 */

'use strict';

const axios = require('axios');
const { emit } = require('../util/logger');

const ZERO = '0x0000000000000000000000000000000000000000';

class OpenSeaEnhancedAPI {
  constructor(apiKey) {
    this.apiKey = apiKey || null;
    this.v1 = 'https://api.opensea.io/api/v1';
    this.v2 = 'https://api.opensea.io/api/v2';
    this.headers = { Accept: 'application/json' };
    if (this.apiKey) this.headers['X-API-KEY'] = this.apiKey;
  }

  extractSlug(urlOrSlug) {
    if (!urlOrSlug.includes('opensea.io')) return String(urlOrSlug).toLowerCase().trim();
    const c = urlOrSlug.match(/opensea\.io\/collection\/([^/?#]+)/i);
    if (c) return c[1].toLowerCase();
    const a = urlOrSlug.match(/opensea\.io\/assets\/[^/]+\/([^/?#]+)/i);
    if (a) return a[1].toLowerCase();
    throw new Error('No se pudo extraer slug de la URL de OpenSea');
  }

  /**
   * v2 /collections/{slug} — endpoint público (funciona sin API key)
   * Devuelve: name, description, contracts[{address,chain}], total_supply, ...
   */
  async getCollectionInfo(slug) {
    const url = `${this.v2}/collections/${slug}`;
    const { data } = await axios.get(url, { headers: this.headers, timeout: 12000, maxRedirects: 0, maxContentLength: 2000000 });
    if (!data) throw new Error('Sin respuesta de OpenSea v2');
    const contracts = Array.isArray(data.contracts) ? data.contracts : [];
    const primary = contracts[0];
    if (!primary || !primary.address) throw new Error('No hay contrato en la colección');
    if (primary.address.toLowerCase() === ZERO) throw new Error('OpenSea devolvió contrato cero');
    return {
      name: data.name || slug,
      slug: data.collection || slug,
      contracts,
      contract: primary.address,
      chain: (primary.chain || 'ethereum').toLowerCase(),
      totalSupply: data.total_supply || null,
      description: data.description || ''
    };
  }

  async getActiveMintOrders(contractAddress, chain = 'ethereum') {
    // v2 seaport listings (opcional — necesita API key para muchos chains)
    if (!this.apiKey) return [];
    try {
      const url = `${this.v2}/orders/${chain}/seaport/listings`;
      const params = {
        asset_contract_address: contractAddress,
        order_by: 'created_date',
        order_direction: 'desc',
        limit: 50
      };
      const { data } = await axios.get(url, { headers: this.headers, params, timeout: 12000 });
      const orders = data.orders || [];
      const now = Math.floor(Date.now() / 1000);
      return orders.filter(o => {
        const s = parseInt(o.listing_time, 10);
        const e = parseInt(o.expiration_time, 10);
        return s <= now && e >= now;
      });
    } catch (_) {
      return [];
    }
  }

  selectBestOrder(orders) {
    if (!orders || orders.length === 0) return null;
    return orders.slice().sort((a, b) =>
      parseFloat(a.current_price || 0) - parseFloat(b.current_price || 0)
    )[0];
  }

  parseSeaportParameters(order) {
    if (!order || !order.protocol_data) return null;
    const p = order.protocol_data.parameters;
    return {
      offerer: p.offerer,
      zone: p.zone,
      zoneHash: p.zoneHash,
      startTime: p.startTime,
      endTime: p.endTime,
      orderType: p.orderType,
      salt: p.salt,
      conduitKey: p.conduitKey,
      totalOriginalConsiderationItems: p.totalOriginalConsiderationItems,
      offer: p.offer || [],
      consideration: p.consideration || []
    };
  }

  /**
   * Devuelve params de mint listos para el engine.
   * Si no hay órdenes Seaport activas asume FREE MINT (price=0) pero
   * SIEMPRE devuelve el contrato real. El server se encarga de invocar
   * mint() directo cuando no hay seaport.
   */
  async fetchMintParams(walletAddress, urlOrSlug) {
    try {
      const slug = this.extractSlug(urlOrSlug);
      emit(`🌊 OpenSea slug: ${slug}`, 'info');
      const info = await this.getCollectionInfo(slug);
      emit(`   📄 ${info.name} — ${info.contract} (${info.chain})`, 'info');

      const orders = await this.getActiveMintOrders(info.contract, info.chain);
      const best = this.selectBestOrder(orders);

      if (!best) {
        // FREE MINT / mint directo del contrato — devolvemos contrato válido con price=0
        emit(`   ℹ️ Sin listings Seaport → FREE MINT (mint directo del contrato)`, 'info');
        return {
          contract: info.contract,
          chain: info.chain,
          collectionName: info.name,
          stageName: 'FreeMintOrDirect',
          eligible: true,
          price: 0, mintFee: 0,
          proof: [], signature: null, timestamp: null,
          seaportParams: null
        };
      }

      const seaport = this.parseSeaportParameters(best);
      return {
        contract: info.contract,
        chain: info.chain,
        collectionName: info.name,
        stageName: 'ActiveMint',
        eligible: true,
        startTime: parseInt(best.listing_time, 10),
        endTime: parseInt(best.expiration_time, 10),
        price: parseFloat(best.current_price || 0) / 1e18,
        mintFee: 0,
        orderId: best.order_hash,
        proof: [], signature: null, timestamp: null,
        seaportParams: seaport,
        takerAddress: walletAddress
      };
    } catch (e) {
      emit(`❌ OpenSea API falló: ${e.message}`, 'err');
      return null;
    }
  }
}

module.exports = { OpenSeaEnhancedAPI };
