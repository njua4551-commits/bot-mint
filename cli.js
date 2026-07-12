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

const { getNetwork, listNetworks } = require('./src/net/networks');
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
    default: process.env.DEFAULT_NETWORK || 'monad',
    choices: networks.map(n => ({ name: `${n.name} (${n.currency}) — chainId ${n.chainId}`, value: n.key }))
  }]);

  const net = getNetwork(networkKey);
  console.log(chalk.cyan(`\n🌐 Conectando a ${net.name} → ${net.defaultRpc}...`));
  const provider = makeHttpProvider(net.defaultRpc, net.chainId || undefined);
  const network = await withTimeout(provider.getNetwork(), 8000, 'getNetwork');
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
      default: 'ultra-fast',
      choices: [
        { name: '👁️  MONITOR (espera hasta que abra)', value: 'monitor' },
        { name: '📋 INFORMATIVO (con confirmación)', value: 'informative' },
        { name: '⚡ ULTRA-FAST (paralelo)', value: 'ultra-fast' },
        { name: '🔥 INSTANT (gas boost + paralelo)', value: 'instant' },
        { name: '🧬 MIRROR MINT (replay del primer mint)', value: 'mirror' }
      ]
    },
    { type: 'input', name: 'url', message: 'URL de la página de mint (o slug de OpenSea):' },
    { type: 'input', name: 'contract', message: 'Contrato NFT (vacío = auto-scrape):', default: '' },
    { type: 'number', name: 'price', message: 'Precio por mint (0 = auto):', default: 0 },
    { type: 'number', name: 'quantity', message: 'Cantidad por wallet:', default: 1 }
  ]);

  if (answers.mode === 'mirror') {
    const contractAddress = answers.contract || null;
    if (!contractAddress) {
      console.log(chalk.red('❌ Mirror Mint requiere contrato (--contract)'));
      process.exit(1);
    }
    const r = await engine.runMirrorMint({
      contractAddress,
      wallets: wallets.wallets,
      quantity: answers.quantity
    });
    console.log(r.success ? chalk.green.bold('\n✅ Mirror OK') : chalk.red.bold('\n❌ Mirror falló'));
    process.exit(r.success ? 0 : 1);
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
    price: answers.price || scraped?.price || 0,
    proof: scraped?.proof || [],
    signature: scraped?.signature || null,
    limit: scraped?.limit || 0,
    timestamp: scraped?.timestamp || 0
  };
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
  process.exit(result.success ? 0 : 1);
}

main().catch(e => {
  console.error(chalk.red('❌ Fatal:'), e);
  process.exit(1);
});
