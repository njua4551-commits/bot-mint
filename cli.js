#!/usr/bin/env node

/**
 * SNIPER ULTRA FUSION v3.0 — CLI
 * ==============================
 * Modo terminal (opcional) para quien no quiere abrir el navegador.
 * Lee wallets desde .env (PRIVATE_KEY_1..N).
 *
 * Para el 99% de casos usá el panel visual (`npm start`).
 */

'use strict';

require('dotenv').config();

const chalk = require('chalk');
const inquirer = require('inquirer');

const { resolveNetwork, listNetworks } = require('./src/net/networks');
const { selectRpc } = require('./src/net/select-rpc');
const { priceLimit } = require('./src/mint/validation');
const { makeHttpProvider, makeWsProvider, withTimeout } = require('./src/net/provider-factory');
const { WalletManager } = require('./src/wallets/manager');
const { MintScraper } = require('./src/mint/scraper');
const { OpenSeaEnhancedAPI } = require('./src/apis/opensea-enhanced');
const { MintEngine } = require('./src/mint/mint-engine');

async function main() {
  console.log(chalk.cyan(`
╔════════════════════════════════════════════════╗
║   ⚡ SNIPER ULTRA FUSION v3.0 · CLI  ⚡        ║
╚════════════════════════════════════════════════╝
`));

  const networks = listNetworks();
  const { networkKey } = await inquirer.prompt([{
    type: 'list',
    name: 'networkKey',
    message: 'Red:',
    default: process.env.DEFAULT_NETWORK || 'monad-testnet',
    choices: networks.map(n => ({ name: n.chainId ? `${n.name} (${n.currency}) — chainId ${n.chainId}` : n.name, value: n.key }))
  }]);

  const custom = networkKey === 'custom' ? await inquirer.prompt([
    { type: 'input', name: 'chainId', message: 'Chain ID esperado:', filter: s => /^\d+$/.test(s) ? Number(s) : NaN },
    { type: 'input', name: 'currency', message: 'Símbolo de la moneda nativa (18 decimales):' },
    { type: 'password', name: 'rpc', message: 'RPC HTTPS:', mask: '*' }
  ]) : {};
  const net = resolveNetwork(networkKey, custom);
  console.log(chalk.cyan(`\n🌐 Conectando a ${net.name}...`));
  const { provider, network, ms } = await selectRpc(net, custom, makeHttpProvider, withTimeout);
  console.log(`Lectura de bloque: ${ms} ms`);
  if (!Number.isSafeInteger(net.chainId) || net.chainId <= 0 ||
      Number(network.chainId) !== net.chainId) {
    throw new Error(`Discordancia de red: configurada=${net.chainId}, proveedor=${network.chainId}`);
  }
  console.log(chalk.green(`✓ Chain ID: ${network.chainId}`));
  const wsProvider = makeWsProvider(net.wsRpc, net.chainId || undefined);

  const wallets = new WalletManager();
  const r = wallets.loadFromEnv(provider);
  if (wallets.count() === 0) {
    console.log(chalk.red('❌ No se encontraron PRIVATE_KEY_* en .env. Usá el panel visual o completá el .env.'));
    process.exit(1);
  }
  console.log(chalk.green(`✓ ${wallets.count()} wallet(s) cargadas (+${r.added})\n`));

  const engine = new MintEngine({ networkConfig: net, provider, wsProvider });
  const opensea = process.env.OPENSEA_API_KEY ? new OpenSeaEnhancedAPI(process.env.OPENSEA_API_KEY) : null;
  const scraper = new MintScraper();

  const answers = await inquirer.prompt([
    {
      type: 'list', name: 'mode',
      message: 'Modo:',
      default: 'monitor',
      choices: [
        { name: '👁️  MONITOR (espera hasta que abra)', value: 'monitor' },
        { name: '📋 INFORMATIVO (con confirmación)', value: 'informative' },
        { name: '⚡ ULTRA-FAST (paralelo)', value: 'ultra-fast' },
        { name: '🔥 INSTANT (gas boost + paralelo)', value: 'instant' },
        { name: 'MIRROR (esperar un mint confirmado)', value: 'mirror' }
      ]
    },
    { type: 'input', name: 'url', message: 'URL de la página de mint (o slug de OpenSea):',
      when: () => net.chainId !== 10143 && networkKey !== 'custom' },
    { type: 'input', name: 'contract', message: 'Contrato NFT (vacío = auto-scrape):', default: '' },
    { type: 'input', name: 'price', message: 'Máximo por NFT (0 = solo gratis):', default: '0' },
    { type: 'confirm', name: 'preview', message: '¿Solo simular, sin firmar ni enviar?', default: true },
    { type: 'input', name: 'budget', message: `Presupuesto del lote con gas de ejecución (${net.currency}):`,
      when: answers => !answers.preview },
    { type: 'number', name: 'quantity', message: 'Cantidad por wallet:', default: 1 }
  ]);

  if (net.chainId === 10143 && answers.url) throw new Error('En Monad Testnet usá solo la dirección del contrato');
  if (!answers.preview && !answers.contract) throw new Error('Verificá el contrato antes de enviar');
  if (!answers.preview && priceLimit(answers.budget) <= 0n) throw new Error('Presupuesto total inválido');
  if (answers.mode === 'mirror') {
    const contractAddress = answers.contract || null;
    if (!contractAddress) {
      console.log(chalk.red('❌ Mirror Mint requiere contrato (--contract)'));
      process.exit(1);
    }
    const r = await engine.runMirrorMint({
      contractAddress,
      price: answers.price,
      budget: answers.budget,
      preview: answers.preview,
      wallets: wallets.wallets,
      quantity: answers.quantity
    });
    process.exit(r.success || r.simulated.length ? 0 : 1);
  }

  // Scrape + manual override
  let scraped = null;
  if (answers.url) {
    const platform = scraper.detectPlatform(answers.url);
    if (platform === 'opensea' && opensea) {
      try { scraped = await opensea.fetchMintParams(wallets.publicList()[0].address, answers.url); } catch (_) {}
    }
    if (!scraped) scraped = await scraper.scrape(answers.url);
  }

  const params = {
    contract: answers.contract || scraped?.contract || null,
    price: answers.price,
    budget: answers.budget,
    preview: answers.preview,
    testOnly: net.chainId === 10143 && !answers.url,
    proof: scraped?.proof || [],
    signature: scraped?.signature || null,
    limit: scraped?.limit || 0,
    timestamp: scraped?.timestamp || 0
  };
  if (answers.url && (!scraped?.contract || scraped.contract.toLowerCase() !== params.contract.toLowerCase())) {
    throw new Error('Contrato sin verificar o distinto de la URL');
  }
  if (scraped?.chain && ({ mainnet: 'ethereum', matic: 'polygon' }[scraped.chain] || scraped.chain) !== networkKey) {
    throw new Error('La red de la URL no coincide');
  }
  if (!params.contract) {
    console.log(chalk.red('❌ No se detectó contrato. Ponelo manualmente con --contract.'));
    process.exit(1);
  }

  if (answers.mode === 'informative') {
    const { ok } = await inquirer.prompt([{
      type: 'confirm', name: 'ok',
      message: `Confirmar mint en ${params.contract} · precio ${params.price} · ${answers.quantity} por wallet · ${wallets.count()} wallets?`,
      default: true
    }]);
    if (!ok) { console.log(chalk.red('cancelado')); process.exit(0); }
  }

  const result = await engine.runWithMonitoring({
    params,
    wallets: wallets.wallets,
    quantity: answers.quantity,
    mode: answers.mode
  });
  process.exit(result.success || result.simulated.length ? 0 : 1);
}

main().catch(e => {
  console.error(chalk.red('❌ Fatal:'), e.shortMessage || e.message);
  process.exit(1);
});
