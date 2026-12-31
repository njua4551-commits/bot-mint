'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createVM } = require('@ethereumjs/vm');
const { createCustomCommon, Mainnet, Hardfork } = require('@ethereumjs/common');
const { createAccount, createAddressFromString: addr } = require('@ethereumjs/util');
const { Interface, concat, hexlify, getBytes, keccak256, getAddress, ZeroAddress } = require('ethers');
const { compile } = require('../scripts/compile-contract');
const { MintEngine } = require('../src/mint/mint-engine');
const { previewWallets } = require('../src/mint/validation');
const { getNetwork } = require('../src/net/networks');
const { discover } = require('../src/mint/discovery');
const { PaperHistory, assess, scenario } = require('../src/mint/paper');

test('reventa: ventas mínimas enteras, sin liquidez, costo cero y un wei de déficit',()=>{
  const sale=(net,cost='10')=>scenario({nfts:3,maxTotalWei:cost},net);
  assert.equal(sale('0.000000000000000005').minSold,2);
  assert.equal(sale('0.000000000000000004').minSold,3);
  assert.equal(sale('0.000000000000000003').minSold,null);
  assert.equal(sale('0').minSold,null);
  assert.equal(sale('0','0').minSold,0);
  assert.equal(sale('1').minSold,1);
  assert.equal(sale('1','3000000000000000001').minSold,null);
});

const { artifact, profile } = compile();
const abi = new Interface(artifact.abi);
const [owner, alice, bob, other] = [1, 2, 3, 4].map(i => getAddress('0x' + String(i).repeat(40)));
const price = 10000000000000001n;
const cap = '0.010000000000000001';

async function fixture(t, { chainId = 10143, unit = price, supply = 3, limit = 2 } = {}) {
  const common = createCustomCommon({ chainId }, Mainnet, { hardfork: Hardfork.Osaka });
  const vm = await createVM({ common });
  for (const account of [owner, alice, bob, other]) {
    await vm.stateManager.putAccount(addr(account), createAccount({ balance: 10n ** 20n }));
  }
  const init = concat(['0x' + artifact.evm.bytecode.object,
    abi.encodeDeploy(['Test', 'T', 'ipfs://example/', supply, limit, unit, owner])]);
  const created = await vm.evm.runCall({ caller: addr(owner), data: getBytes(init), gasLimit: 10000000n });
  if (created.execResult.exceptionError) throw Error(abi.parseError(hexlify(created.execResult.returnValue)).name);
  const target = created.createdAddress;
  const contract = getAddress(target.toString());
  const pendingDir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mint-offline-'));
  t.after(() => fs.rmSync(pendingDir, { recursive: true, force: true }));

  async function run(from, data, value = 0n) {
    const { execResult } = await vm.evm.runCall({
      caller: addr(from), to: target, value, data: getBytes(data), gasLimit: 3000000n
    });
    if (execResult.exceptionError) {
      const error = new Error(abi.parseError(hexlify(execResult.returnValue))?.name || 'revert');
      error.code = 'CALL_EXCEPTION';
      throw error;
    }
    return execResult;
  }
  async function call(from, name, args = [], value = 0n) {
    const result = await run(from, abi.encodeFunctionData(name, args), value);
    const decoded = abi.decodeFunctionResult(name, result.returnValue);
    if (decoded.length) return decoded[0];
  }
  // The VM has shared mutable state. Serialize checkpoints to emulate independent eth_call requests.
  let tail = Promise.resolve();
  function serial(fn) {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  }
  const signed = [], attempts = [], receipts = new Map();
  const provider = {
    async getNetwork() { return { chainId: BigInt(chainId) }; },
    async getCode(to) { return hexlify(await vm.stateManager.getCode(addr(to))); },
    async getBalance() { return 10n ** 20n; },
    async getFeeData() { return { maxFeePerGas: 100000000000n, maxPriorityFeePerGas: 1n }; },
    async getTransactionCount() { return 5; },
    async estimateGas() { return 180000n; },
    call(tx) {
      assert.equal(getAddress(tx.to), contract);
      return serial(async () => {
        await vm.stateManager.checkpoint();
        try { return hexlify((await run(tx.from || owner, tx.data, tx.value)).returnValue); }
        finally { await vm.stateManager.revert(); }
      });
    },
    async getTransactionReceipt(hash) { return receipts.get(hash) || null; },
    async getTransaction() { return null; },
    async broadcastTransaction(marker) {
      attempts.push(marker);
      const { from, tx } = signed[Number(marker) - 1];
      assert.equal(tx.to, contract);
      assert.equal(tx.chainId, 10143);
      const result = await serial(() => run(from, tx.data, tx.value));
      const hash = keccak256(marker);
      const logs = result.logs.map(([address, topics]) => ({ address: hexlify(address), topics: topics.map(hexlify) }));
      const receipt = { status: 1, hash, blockNumber: 42, logs };
      receipts.set(hash, receipt);
      return { hash, wait: async () => receipt };
    }
  };
  const wallets = [alice, other, bob].map(address => ({
    address, wallet: { address, provider, async signTransaction(tx) {
      // Only a one-byte index; no keys, signatures, encoded transactions or RPC.
      return hexlify(Uint8Array.of(signed.push({ from: address, tx })));
    } }
  }));
  const engine = () => new MintEngine({ networkConfig: getNetwork('monad-testnet'), provider,
    opts: { pendingDir, intervalMs: 1 } });
  async function open(allowed = [alice]) {
    await call(owner, 'setWhitelist', [allowed, true]);
    await call(owner, 'setSaleActive', [true]);
  }
  const request = { params: { contract, testOnly: true, preview: false }, wallets, mode: 'instant', quantity: 1 };
  return { contract, engine, call, open, request, signed, attempts, provider, pendingDir };
}

test('radar: eventos recientes, duplicados, falsos y ventas que ya se cerraron', async t => {
  const f = await fixture(t);
  await f.open();
  const sale = active => abi.encodeEventLog(abi.getEvent('SaleStatusChanged'), [active]);
  const valid = { ...sale(true), address: f.contract, blockNumber: 500, index: 1 };
  f.provider.getBlockNumber = async () => 500;
  f.provider.getLogs = async filter => {
    assert.deepEqual(filter, { fromBlock: 401, toBlock: 500, topics: valid.topics });
    return [valid, { ...valid, index: 0, ...sale(false) }, { ...valid, index: 2, ...sale(false), removed: true },
      { ...valid, address: other }, { ...valid, address: bob, blockNumber: 400 }];
  };
  const scan = await discover(f.engine());
  assert.equal(scan.unverified, 1);
  assert.deepEqual(scan.matches, [{ address: f.contract, block: 500, remaining: '3', unitWei: String(price) }]);
  assert.equal((await discover(f.engine(), 3)).matches.length, 0);
  await f.call(owner, 'pause');
  assert.equal((await discover(f.engine())).matches.length, 0);
  await f.call(owner, 'unpause');
  await f.call(owner, 'setSaleActive', [false]);
  assert.equal((await discover(f.engine())).matches.length, 0);
  f.provider.getNetwork = async () => ({ chainId: 143n });
  await assert.rejects(discover(f.engine()), /Discordancia/);
  assert.equal(f.signed.length, 0);
});

test('vigilar espera la apertura, simula una vez y nunca firma, incluso con firmantes cargados', async t => {
  const f = await fixture(t);
  const engine = f.engine();
  engine.opts.watchIntervalMs = 1;
  const request = { ...f.request, mode: 'watch', params: { ...f.request.params, price: cap, preview: true } };
  await assert.rejects(engine.runWithMonitoring({ ...f.request, mode: 'watch' }), /solo permite simular/);
  const check = engine.checkMintAvailability.bind(engine);
  let checks = 0;
  engine.checkMintAvailability = async (...args) => {
    if (++checks === 2) await f.open();
    return check(...args);
  };
  const r = await engine.runWithMonitoring(request);
  assert.equal(r.simulated.length, 1);
  assert.equal(r.skipped.length, 2);
  await f.call(owner, 'setSaleActive', [false]);
  engine.opts.watchChecks = 1;
  await assert.rejects(engine.runWithMonitoring(request), /Tiempo de espera/);
  engine.opts.watchChecks = 50;
  engine.checkMintAvailability = async (...args) => {
    const status = await check(...args);
    engine.stop();
    return status;
  };
  await assert.rejects(engine.runWithMonitoring(request), /Detenido/);
  assert.equal(f.signed.length, 0);
  assert.equal(f.attempts.length, 0);
});

test('informe persistente: gas, margen neto y equilibrio exactos; omite firmas, errores crudos y direcciones completas', async t => {
  const f = await fixture(t);
  await f.open();
  const input = { chainId: 10143, currency: 'MON', contract: f.contract, quantity: 2, mode: 'auto' };
  const result = await f.engine().runWithMonitoring({ ...f.request, quantity: 2,
    params: { ...f.request.params, preview: true, price: cap } });
  result.errors.push({ address: other, error: 'RPC https://private.invalid/session' });
  const report = assess(input, result);
  assert.equal(report.nfts, 2);
  assert.equal(report.risk, 'review');
  assert.equal(report.rows[1].detail, 'Fuera de la lista');
  assert.equal(report.estimatedGasWei, '36000000000000000');
  assert.equal(report.estimatedTotalWei, '56000000000000002');
  assert.equal(report.estimatedPerNftWei, '28000000000000001');
  const uneven=assess(input,{...result,simulated:[{...result.simulated[0],estimatedGasWei:'1'}]});
  assert.equal(uneven.estimatedPerNftWei,'10000000000000002');
  assert.equal(report.maxGasWei, '70000000000000000');
  assert.equal(report.maxTotalWei, '90000000000000002');
  assert.equal(report.breakEvenWei, '45000000000000001');
  const history = new PaperHistory(f.pendingDir);
  history.save(report);
  const [saved] = new PaperHistory(f.pendingDir).list();
  assert.deepEqual(saved, report);
  assert.equal(scenario(saved, '0.045').marginWei, '-2');
  assert.equal(scenario(saved, '0.045000000000000001').marginWei, '0');
  assert.equal(scenario(saved, '0.05').marginWei, '9999999999999998');
  assert.throws(() => scenario(saved, '-1'), /inválido/);
  const raw = fs.readFileSync(history.file, 'utf8');
  assert.ok(!raw.includes(alice) && !raw.includes('private.invalid'));
  assert.equal(fs.statSync(history.file).mode & 0o777, 0o600);
  const bad = assess(input, { error: 'El código no coincide con WhitelistTestNFT' });
  assert.equal(bad.risk, 'blocked');
  assert.equal(scenario(bad, '1'), null);
  assert.equal(bad.estimatedPerNftWei,null);
  assert.ok(bad.checks.includes('Código de contrato no reconocido'));
  fs.writeFileSync(history.file, '{');
  assert.throws(() => history.save(report), /ilegible/);
  assert.equal(fs.readFileSync(history.file, 'utf8'), '{');
  assert.equal(f.signed.length, 0);
});

test('presupuesto cubre todo el lote con gas; un wei de menos o un alza posterior bloquean la firma', async t => {
  const f = await fixture(t);
  await f.open([alice, bob]);
  const req = { ...f.request, params: { ...f.request.params, price: cap, budget: '0.160000000000000001' } };
  await assert.rejects(f.engine().runWithMonitoring(req), /Presupuesto insuficiente/);
  assert.equal(f.signed.length, 0);
  req.params.budget = '0.160000000000000002';
  const fees = f.provider.getFeeData;
  let calls = 0;
  f.provider.getFeeData = async () => ++calls === 1 ? fees() : { maxFeePerGas: 100000000001n, maxPriorityFeePerGas: 1n };
  const changed = await f.engine().runWithMonitoring(req);
  assert.equal(changed.errors.length, 2);
  assert.match(changed.errors[0].error, /presupuesto/);
  assert.equal(f.signed.length, 0);
  f.provider.getFeeData = fees;
  assert.equal((await f.engine().runWithMonitoring(req)).results.length, 2);
  assert.equal(f.signed.length, 2);
});

test('compilación reproducible, una sola función mint y creación exclusiva en 10143', async t => {
  assert.deepEqual(profile, require('../src/mint/testnet-profile.json'));
  assert.equal(abi.getFunction('mint').format(), 'mint(uint256)');
  assert.equal(abi.hasFunction('setBaseURI'), false);
  await assert.rejects(fixture(t, { chainId: 143 }), /InvalidConfiguration/);
  await assert.rejects(fixture(t, { limit: 4 }), /InvalidConfiguration/);
});

test('contrato: permisos, pago exacto, pausa, transferencias, cupos, revocación y retiro', async t => {
  const { call, open } = await fixture(t);
  for (const [name, args] of [['setWhitelist', [[other], true]], ['setSaleActive', [true]],
    ['withdraw', [other]], ['pause', []]]) {
    await assert.rejects(call(other, name, args), /OwnableUnauthorizedAccount/);
  }
  await assert.rejects(call(owner, 'renounceOwnership'), /InvalidConfiguration/);
  await assert.rejects(call(owner, 'setWhitelist', [[ZeroAddress], true]), /InvalidConfiguration/);
  await assert.rejects(call(alice, 'mint', [1], price), /SaleClosed/);
  await open([alice, bob]);
  await assert.rejects(call(other, 'mint', [1], price), /NotWhitelisted/);
  await assert.rejects(call(alice, 'mint', [0]), /InvalidQuantity/);
  for (const paid of [price - 1n, price + 1n]) await assert.rejects(call(alice, 'mint', [1], paid), /IncorrectPayment/);
  await call(alice, 'mint', [2], price * 2n);
  assert.equal(await call(other, 'tokenURI', [1]), 'ipfs://example/1.json');
  await call(owner, 'pause');
  await assert.rejects(call(bob, 'mint', [1], price), /EnforcedPause/);
  await call(alice, 'transferFrom', [alice, other, 1]);
  await call(owner, 'unpause');
  await assert.rejects(call(alice, 'mint', [1], price), /WalletLimitExceeded/);
  await call(owner, 'setWhitelist', [[bob], false]);
  await assert.rejects(call(bob, 'mint', [1], price), /NotWhitelisted/);
  await call(owner, 'setWhitelist', [[bob], true]);
  await assert.rejects(call(bob, 'mint', [2], price * 2n), /SoldOut/);
  await call(bob, 'mint', [1], price);
  assert.equal(await call(bob, 'totalMinted'), 3n);
  await call(owner, 'transferOwnership', [other]);
  assert.equal(await call(owner, 'owner'), owner);
  await call(other, 'acceptOwnership');
  await assert.rejects(call(owner, 'withdraw', [other]), /OwnableUnauthorizedAccount/);
  await call(other, 'withdraw', [other]);
});

test('AUTOPILOT con solo dirección: 2 autorizadas, 1 excluida, vista previa y mint ERC721 en VM', async t => {
  const f = await fixture(t, { unit: 0n });
  await f.open([alice, bob]);
  const engine = f.engine();
  const req = { ...f.request, mode: 'monitor' };
  const preview = await engine.runWithMonitoring({ ...req, params: { ...req.params, preview: true } });
  assert.equal(preview.simulated.length, 2);
  assert.equal(preview.success, false);
  assert.equal(f.signed.length, 0);
  assert.equal(await f.call(owner, 'totalMinted'), 0n);
  const r = await engine.runWithMonitoring(req);
  assert.deepEqual(r.results.map(x => x.address), [alice, bob]);
  assert.deepEqual(r.skipped.map(x => x.address), [other]);
  assert.equal(f.attempts.length, 2);
  assert.equal(await f.call(owner, 'balanceOf', [other]), 0n);
  assert.equal(await f.call(owner, 'totalMinted'), 2n);
  assert.equal(r.results[0].method, 'mint(uint256)');
  assert.doesNotThrow(() => JSON.stringify(r));
});

test('precio con 18 decimales, cupo y suministro: ni redondeo ni exceso de envíos', async t => {
  const f = await fixture(t);
  await f.open([alice, bob]);
  const e = f.engine();
  for (const invalid of ['0', '0.01', '1e2', '0.0000000000000000001', 0.1]) {
    f.request.params.price = invalid;
    await assert.rejects(e.runWithMonitoring(f.request), /Precio/);
  }
  assert.equal(f.signed.length, 0);
  f.request.params.price = cap;
  const r = await e.runWithMonitoring({ ...f.request, quantity: 2 });
  assert.equal(r.results.length, 1);
  assert.equal(f.signed[0].tx.value, 20000000000000002n);
  const next = await e.runWithMonitoring(f.request);
  assert.equal(next.results[0].address, bob);
  await assert.rejects(e.runWithMonitoring({ ...f.request, mode: 'monitor' }), /Suministro/);
  assert.equal(f.attempts.length, 2);
});

test('INSTANT no ignora venta cerrada, pausa, firma incorrecta del código, saldo, gas ni simulación', async t => {
  const f = await fixture(t, { unit: 0n });
  const e = f.engine();
  const run = () => e.runWithMonitoring(f.request);
  await assert.rejects(run(), /cerrada/);
  await f.open();
  await f.call(owner, 'pause');
  await assert.rejects(run(), /pausa/);
  await f.call(owner, 'unpause');
  const saved = { ...f.provider };
  f.provider.getCode = async () => '0x6000';
  await assert.rejects(run(), /no coincide/);
  for (const [key, fn, reason] of [
    ['getBalance', async () => 0n, /Saldo/],
    ['estimateGas', async () => 900000n, /Gas/],
    ['call', tx => tx.data.startsWith(abi.getFunction('mint').selector)
      ? Promise.reject({ code: 'CALL_EXCEPTION' }) : saved.call(tx), /Simulación/]
  ]) {
    Object.assign(f.provider, saved, { [key]: fn });
    assert.match((await run()).errors[0].error, reason);
  }
  assert.equal(f.signed.length, 0);
});

for (const phase of ['sin respuesta', 'sin recibo', 'confirmada tras timeout', 'revertida', 'sin NFT']) {
  test(`RPC ${phase}: un solo intento, incluso con reinicio si queda pendiente`, async t => {
    const f = await fixture(t, { unit: 0n });
    await f.open();
    const submit = f.provider.broadcastTransaction;
    f.provider.broadcastTransaction = async marker => {
      const hash = keccak256(marker);
      const file = fs.readdirSync(f.pendingDir).find(name => name.endsWith('.json'));
      assert.equal(JSON.parse(fs.readFileSync(`${f.pendingDir}/${file}`, 'utf8')).hash, hash);
      if (phase === 'confirmada tras timeout') await submit(marker);
      else f.attempts.push(marker);
      if (phase === 'sin respuesta') throw new Error('timeout');
      return { hash, async wait() {
        if (phase === 'revertida') return { hash, status: 0 };
        if (phase === 'sin NFT') return { hash, status: 1, logs: [] };
        throw new Error('timeout');
      } };
    };
    const r = await f.engine().runWithMonitoring(f.request);
    if (phase === 'confirmada tras timeout') assert.equal(r.results.length, 1);
    else if (phase === 'revertida') assert.equal(r.errors.length, 1);
    else {
      assert.equal(r.pending.length, 1);
      const again = await f.engine().runWithMonitoring({ ...f.request, quantity: 2 });
      assert.equal(again.pending[0].txHash, r.pending[0].txHash);
    }
    assert.equal(f.attempts.length, 1);
    assert.equal(f.signed.length, 1);
  });
}

test('simulación por defecto con direcciones públicas, sin firmante ni autorización para enviar', async t => {
  const f = await fixture(t, { unit: 0n });
  await f.open();
  const opts = { chainId: 10143, preview: true };
  const wallets = previewWallets([alice, other], opts, f.provider);
  for (const bad of [[alice, alice], [ZeroAddress], ['0x123'], []]) {
    assert.throws(() => previewWallets(bad, opts, f.provider));
  }
  for (const bad of [{ preview: false }, { chainId: 0 }, { chainId: '143' }, { url: 'https://example.com' }]) {
    assert.throws(() => previewWallets([alice], { ...opts, ...bad }, f.provider));
  }
  const r = await f.engine().runWithMonitoring({ ...f.request, wallets, params: { contract: f.contract } });
  assert.equal(r.simulated[0].address, alice);
  assert.equal(r.simulated[0].maxGasWei, '70000000000000000');
  assert.equal(r.skipped[0].address, other);
  assert.equal(f.attempts.length, 0);
});

test('se comprueba la lista antes de abrir, sin fingir una simulación exitosa', async t => {
  const f = await fixture(t, { unit: 0n });
  await f.call(owner, 'setWhitelist', [[alice], true]);
  const r = await f.engine().runWithMonitoring({ ...f.request, mode: 'monitor',
    params: { contract: f.contract, preview: true } });
  assert.deepEqual(r.eligible, [alice]);
  assert.equal(r.skipped.length, 2);
  assert.equal(r.reason, 'Venta cerrada');
  assert.equal(r.simulated.length, 0);
  assert.equal(f.signed.length, 0);
});

test('reservas exclusivas entre procesos: cambiar cantidad no libera y un archivo dañado bloquea', async t => {
  const f = await fixture(t, { unit: 0n });
  await f.open();
  const scope = { contract: f.contract, address: alice, chainId: 10143, quantity: 1, nonce: 5 };
  const first = f.engine().pending;
  const next = f.engine().pending;
  const hash = keccak256('0x01');
  first.reserve(scope, hash);
  assert.throws(() => next.reserve({ ...scope, quantity: 2 }, keccak256('0x02')), /EEXIST/);
  next.release(scope, keccak256('0x02'));
  assert.equal(first.read(scope).hash, hash);
  assert.equal(next.read({ ...scope, chainId: 143 }), null);
  assert.equal(next.read({ ...scope, contract: other }), null);
  fs.writeFileSync(first.file(scope), '{');
  await assert.rejects(f.engine().runWithMonitoring(f.request), /ilegible/);
  assert.equal(f.signed.length, 0);
});

test('un hash tardío se concilia aun con venta cerrada y cupo agotado; el nonce solo no basta', async t => {
  const f = await fixture(t, { unit: 0n, limit: 1 });
  await f.open();
  const getReceipt = f.provider.getTransactionReceipt;
  const submit = f.provider.broadcastTransaction;
  f.provider.broadcastTransaction = async marker => {
    await submit(marker);
    throw new Error('timeout');
  };
  f.provider.getTransactionReceipt = async () => null;
  const first = await f.engine().runWithMonitoring(f.request);
  assert.equal(first.pending.length, 1);
  await f.call(owner, 'setSaleActive', [false]);
  f.provider.getTransactionCount = async () => 6;
  const blocked = await f.engine().runWithMonitoring(f.request);
  assert.equal(blocked.pending[0].nonce, 5);
  assert.match(blocked.pending[0].reason, /consumido/);
  f.provider.getTransactionReceipt = async hash => ({ ...await getReceipt(hash), hash: keccak256('0xff') });
  assert.equal((await f.engine().runWithMonitoring(f.request)).pending.length, 1);
  let reads=0;
  f.provider.getTransaction=async hash=>({hash});
  f.provider.getTransactionReceipt=async()=>{reads++;return null};
  const missing=await f.engine().runWithMonitoring(f.request);
  assert.equal(reads,2);
  assert.equal(missing.pending[0].txHash,first.pending[0].txHash);
  const interrupted=f.engine();
  f.provider.getTransaction=async hash=>{
    setTimeout(()=>interrupted.stop(),20);
    return {hash};
  };
  const stopped=await interrupted.runWithMonitoring(f.request);
  assert.equal(reads,3);
  assert.equal(stopped.pending[0].txHash,first.pending[0].txHash);
  reads=0;
  f.provider.getTransaction=async hash=>({hash});
  const slow=f.engine();
  f.provider.getTransactionReceipt=async()=>{
    if(++reads===1)return null;
    slow.stop();
    return new Promise(()=>{});
  };
  const cancelled=await slow.runWithMonitoring(f.request);
  assert.equal(reads,2);
  assert.equal(cancelled.pending[0].txHash,first.pending[0].txHash);
  reads=0;
  f.provider.getTransactionReceipt=async hash=>++reads===2?getReceipt(hash):null;
  const recovered = await f.engine().runWithMonitoring({ ...f.request, quantity: 2 });
  assert.equal(reads,2);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.results[0].txHash, first.pending[0].txHash);
  assert.equal(recovered.results[0].quantity, 1);
  assert.deepEqual(fs.readdirSync(f.pendingDir).filter(name => name !== '.locks'), []);
  assert.equal(f.attempts.length, 1);
  assert.equal(f.signed.length, 1);
});
