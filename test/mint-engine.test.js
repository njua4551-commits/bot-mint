'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MintEngine, validateQuantity, chainIdNumber } = require('../src/mint/mint-engine');
const { OperationLock } = require('../src/mint/operation-lock');

const ADDRESS = '0x0000000000000000000000000000000000000001';

function engine(chainId, code = '0x6000') {
  return new MintEngine({
    networkConfig: { key: `mock-${chainId}`, chainId, gas: { gasLimit: 1, maxFeePerGas: '1', maxPriorityFeePerGas: '1' } },
    provider: {
      async getNetwork() { return { chainId: BigInt(chainId) }; },
      async getCode() { return code; }
    }
  });
}

test('valida cantidades enteras positivas y rechaza decimales, cero y texto', () => {
  assert.equal(validateQuantity(1), 1);
  for (const value of [0, -1, 1.5, 101, NaN, Infinity, '1', 1n, true]) {
    assert.throws(() => validateQuantity(value), /entero positivo/);
  }
});

test('verifica chainId real para varias redes sin RPC real', async () => {
  for (const chainId of [1, 137, 8453, 42161]) {
    assert.equal(await engine(chainId).verifyProviderNetwork(), chainId);
  }
  const wrong = new MintEngine({
    networkConfig: { key: 'base', chainId: 8453 },
    provider: { async getNetwork() { return { chainId: 1n }; } }
  });
  await assert.rejects(() => wrong.verifyProviderNetwork(), /Discordancia/);
  const unknown = engine(0);
  await assert.rejects(() => unknown.verifyProviderNetwork(), /desconocida/);
});

test('valida bytecode y dirección de contrato antes de firmar', async () => {
  assert.equal(await engine(1).validateContractAddress(ADDRESS), ADDRESS);
  await assert.rejects(() => engine(1, '0x').validateContractAddress(ADDRESS), /no hay bytecode/);
  await assert.rejects(() => engine(1).validateContractAddress('not-an-address'), /Contrato inválido/);
});

test('aísla operaciones por red, contrato y cantidad', () => {
  const lock = new OperationLock();
  const first = lock.acquire({ chainId: 1, contract: ADDRESS, quantity: 1 });
  assert.throws(() => lock.acquire({ chainId: 1, contract: ADDRESS, quantity: 1 }), /ya activa/);
  assert.doesNotThrow(() => lock.acquire({ chainId: 137, contract: ADDRESS, quantity: 1 }).release());
  assert.doesNotThrow(() => lock.acquire({ chainId: 1, contract: ADDRESS, quantity: 2 }).release());
  first.release();
  assert.doesNotThrow(() => lock.acquire({ chainId: 1, contract: ADDRESS, quantity: 1 }).release());
});

test('un lote pendiente no cuenta como éxito ni fallo', async () => {
  const e = engine(1);
  e.mintSingleWallet = async () => ({ success: false, pending: true, txHash: '0xabc' });
  const batch = await e.executeParallelMint({ params: {}, wallets: [{ address: ADDRESS, wallet: { address: ADDRESS } }], quantity: 1 });
  assert.equal(batch.results.length, 0);
  assert.equal(batch.errors.length, 0);
  assert.equal(batch.pending[0].txHash, '0xabc');
});

test('información incompleta no autoriza; pausa y suministro prevalecen sobre la apertura', async () => {
  const e = engine(10143);
  assert.equal((await e.checkWalletWhitelist(ADDRESS, {})).hasWL, false);
  await assert.rejects(e.checkMintAvailability({}), /verificar/);
  const c = { saleActive: async () => true, paused: async () => true, maxSupply: async () => 3n,
    totalMinted: async () => 2n };
  assert.equal((await e.checkMintAvailability(c)).available, false);
  assert.equal((await e.checkMintAvailability(c, 2)).reason, 'Suministro insuficiente');
  assert.equal(e.buildCandidates({}, 2).some(c => c.name === 'mint()'), false);
});

test('DETENER interrumpe la espera y permite una operación nueva', async () => {
  const e = engine(10143);
  const waiting = e.waitForMint({}, {}, 60000);
  e.stop();
  await assert.rejects(waiting, /Detenido/);
  e.resetStop();
  assert.equal((await e.waitForMint({ saleActive: async () => true }, {}, 1)).available, true);
});

test('consulta el hash pendiente', async () => {
  const e = engine(1);
  e.provider.getTransactionReceipt = async () => null;
  e.provider.getTransaction = async hash => ({ hash });
  assert.deepEqual(await e.resolveKnownTransaction('0xhash'), {
    state: 'pending', transaction: { hash: '0xhash' }
  });
});

test('el monitor reintenta lecturas transitorias, pero no una discrepancia de red', async () => {
  const e = engine(10143);
  let attempts = 0;
  const contract = { saleActive: async () => {
    if (++attempts < 3) throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    return true;
  } };
  assert.equal((await e.waitForMint(contract, {}, 1)).available, true);
  assert.equal(attempts, 3);
  e.provider.getNetwork = async () => ({ chainId: 143n });
  await assert.rejects(e.waitForMint(contract, {}, 1), /Discordancia/);
  assert.equal(attempts, 3);
});
