'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Interface, id, keccak256, zeroPadValue, ZeroAddress } = require('ethers');
const { MintEngine, DEFAULT_MINT_ABI } = require('../src/mint/mint-engine');
const { previewWallets } = require('../src/mint/validation');
const { resolveNetwork, listNetworks } = require('../src/net/networks');
const { assess } = require('../src/mint/paper');

const custom = { chainId: 1234567, currency: 'demo', rpc: 'https://rpc.invalid/path' };
const address = '0x' + '1'.repeat(40), contract = '0x' + '2'.repeat(40);
const abi = new Interface([...DEFAULT_MINT_ABI, 'function ownerOf(uint256) view returns (address)']);

test('EVM: configuración independiente, sin divulgar RPC ni suplantar redes predefinidas', () => {
  const networks = listNetworks();
  const ids = networks.filter(n => n.key !== 'custom').map(n => n.chainId);
  assert.equal(new Set(ids).size, ids.length);
  for (const entry of networks) {
    assert.ok(!('defaultRpc' in entry) && !('wsRpc' in entry));
    if (entry.key !== 'custom') assert.equal(resolveNetwork(entry.key).chainId, entry.chainId);
  }
  const net = resolveNetwork('custom', custom);
  assert.equal(net.currency, 'DEMO');
  assert.equal(net.chainId, custom.chainId);
  assert.equal(resolveNetwork('custom', { ...custom, rpc: 'http://127.0.0.1:8545' }).wsRpc, null);
  assert.equal(resolveNetwork('base', { rpc: custom.rpc }).chainId, 8453);
  assert.throws(() => resolveNetwork('base', { chainId: 1 }));
  assert.throws(() => resolveNetwork('__proto__'));
  for (const chainId of [0, -1, 1.25, '123', 2 ** 53, 10143, 1, 8453]) {
    assert.throws(() => resolveNetwork('custom', { ...custom, chainId }));
  }
  for (const rpc of ['', 'file:///tmp/no', 'http://rpc.invalid', 'https://u:p@rpc.invalid', undefined]) {
    assert.throws(() => resolveNetwork('custom', { ...custom, rpc }));
  }
  assert.throws(() => resolveNetwork('custom', { ...custom, currency: '<script>' }));
});

// Fake JSON-RPC runner with real ABI encoding. No wallets, keys or sockets.
function fixture(t, net, legacy = false) {
  const pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evm-test-'));
  t.after(() => fs.rmSync(pendingDir, { recursive: true, force: true }));
  const calls = [], signed = [], sent = [];
  const flags = { allowed: true, erc721: true, chain: net.chainId, closed: 0 };
  const provider = {
    async getNetwork() { return { chainId: BigInt(flags.chain) }; },
    async getCode() { return '0x6000'; },
    async getBalance() { return 10n ** 18n; },
    async getTransactionCount() { return 7; },
    async getFeeData() {
      return legacy ? { gasPrice: 1000000n, maxFeePerGas: null, maxPriorityFeePerGas: null }
        : { maxFeePerGas: 1000000n, maxPriorityFeePerGas: 1000n };
    },
    async getBlock() { return { baseFeePerGas: legacy ? null : 1n }; },
    async estimateGas(tx) { calls.push(tx); return 95000n; },
    async call(tx) {
      assert.equal(tx.to, contract);
      const { name, args, fragment } = abi.parseTransaction(tx);
      let value;
      switch (name) {
        case 'ownerOf': value = flags.owner ?? address; break;
        case 'supportsInterface': value = flags.erc721 && args[0] === '0x80ac58cd'; break;
        case 'mintPrice': value = 3n; break;
        case 'saleActive': value = flags.closed-- <= 0; break;
        case 'paused': value = false; break;
        case 'maxSupply': value = 100n; break;
        case 'totalMinted': value = 12n; break;
        case 'isWhitelisted': value = flags.allowed && args[0] === address; break;
        case 'maxPerWallet': value = 2n; break;
        case 'mintedBy': value = 0n; break;
        case 'mint':
          assert.equal(tx.from, address);
          assert.equal(tx.value, 3n * args[0]);
          return '0x';
        default: throw new Error(`Método inesperado: ${name}`);
      }
      return abi.encodeFunctionResult(fragment, [value]);
    },
    async broadcastTransaction(marker) {
      sent.push(marker);
      const hash = keccak256(marker);
      const topics = [id('Transfer(address,address,uint256)'), zeroPadValue(ZeroAddress, 32),
        zeroPadValue(address, 32), zeroPadValue('0x01', 32)];
      return { hash, wait: async () => ({ hash, status: 1, blockNumber: 42, logs: [{ address: contract, topics }] }) };
    }
  };
  const engine = new MintEngine({ provider, networkConfig: net, opts: { pendingDir, watchIntervalMs: 1 } });
  const params = { contract, price: '0.000000000000000003', preview: true };
  const wallets = previewWallets([address], { preview: true, chainId: net.chainId }, provider);
  const request = { mode: 'watch', quantity: 1, wallets, params };
  const signer = { address, wallet: { address, provider, async signTransaction(tx) {
    signed.push(tx);
    return '0x01';
  } } };
  const send = budget => engine.runWithMonitoring({ ...request, mode: 'safe', wallets: [signer],
    params: { ...params, preview: false, budget } });
  return { flags, request, provider, engine, calls, signed, sent, send };
}

const witness = ['0x' + 'ab'.repeat(32)];
test('Radar EVM: valida ERC721 y descarta ventas cerradas', async t => {
  const { discover } = require('../src/mint/discovery');
  const f = fixture(t, resolveNetwork('base'));
  f.provider.getBlockNumber = async () => 300;
  f.provider.getLogs = async () => [{address:contract, blockNumber:300,index:1,
    topics:[id('SaleStatusChanged(bool)')],data:zeroPadValue('0x01',32)}];
  assert.equal((await discover(f.engine)).matches[0].unitWei,'3');
  f.flags.closed=1;
  assert.equal((await discover(f.engine)).matches.length,0);
  f.flags.erc721=false;
  assert.equal((await discover(f.engine)).matches.length,0);
});
test('la guía de acceso guarda solo categorías, nunca la prueba ni errores RPC', () => {
  const report = result => assess({chainId:8453,currency:'ETH',quantity:1,contract},result);
  const blocked = report({error:`SeaDrop: acceso configurado por lista Merkle ${witness[0]}`});
  assert.equal(blocked.hint,'seadrop-private');
  assert(!JSON.stringify(blocked).includes(witness[0]));
  assert.equal(report({skipped:[{address,code:'INVALID_PROOF'}]}).hint,'merkle');
  assert.equal(report({skipped:[{address,code:'DENIED'}]}).hint,'denied');
  assert.equal(report({error:'consulta interrumpida'}).hint,'unknown');
});
test('SeaDrop: detecta rutas y simula solo fase pública inequívoca en el distribuidor', async t => {
  const f = fixture(t, resolveNetwork('monad'));
  const router = '0x00005ea00ac477b1030ce78506496e8c2de24bf5';
  const api = new Interface([
    'function getPublicDrop(address) view returns ((uint80,uint48,uint48,uint16,uint16,bool))',
    'function getAllowListMerkleRoot(address) view returns (bytes32)',
    ...['getSigners','getTokenGatedAllowedTokens','getAllowedFeeRecipients'].map(n => `function ${n}(address) view returns (address[])`),
    'function mintPublic(address,address,address,uint256) payable'
  ]);
  const original = f.provider.call;
  let root = '0x'+'00'.repeat(32), minted = 0, price = 3, timestamp = 120, calls = 0;
  let signers = [], tokens = [], fees = ['0x'+'4'.repeat(40)];
  f.provider.getBlock = async () => ({timestamp,baseFeePerGas:1n});
  f.provider.call = async tx => {
    if (tx.to.toLowerCase() === router) {
      const {name,args,fragment} = api.parseTransaction(tx);
      assert.equal(args[0], contract);
      if (name === 'mintPublic') {
        assert.equal(args[2], ZeroAddress);
        assert.equal(tx.from, address);
        assert.equal(tx.value, 3n);
        calls++;
        return '0x';
      }
      return api.encodeFunctionResult(fragment, [{ getPublicDrop:[price,100,200,2,250,true],
        getSigners:signers, getTokenGatedAllowedTokens:tokens, getAllowListMerkleRoot:root,
        getAllowedFeeRecipients:fees }[name]]);
    }
    const {name,fragment} = abi.parseTransaction(tx);
    if (name === 'mintPrice') return '0x';
    if (name === 'getActiveClaimConditionId') return '0x';
    if (name === 'getMintStats') return abi.encodeFunctionResult(fragment,[minted,8,10]);
    return original(tx);
  };
  const run = (params = {}) => f.engine.runWithMonitoring({ ...f.request, mode:'safe',
    params:{...f.request.params,...params} });
  assert.equal((await run()).simulated.length,1);
  assert.equal(f.calls[0].to.toLowerCase(),router);
  minted = 2;
  assert.equal((await run()).skipped.length,1);
  minted = 0;
  await assert.rejects(run({preview:false}), /SeaDrop/);
  await assert.rejects(run({preview:false,publicDrop:true}), /distribuidor desconocido/);
  await assert.rejects(run({proof:witness}), /SeaDrop/);
  root = witness[0];
  await assert.rejects(run(), /Merkle/);
  root = '0x'+'00'.repeat(32);
  signers = [address];
  await assert.rejects(run(), /firma oficial/);
  signers = [];
  tokens = [contract];
  await assert.rejects(run(), /tenencia de NFT/);
  tokens = [];
  fees.push(address);
  await assert.rejects(run(), /ambiguo/);
  fees.pop();
  price = 4;
  await assert.rejects(run(), /superior/);
  price = 3;
  timestamp = 201;
  await assert.rejects(run(), /cerrada/);
  assert.equal(calls,1);
  assert.equal(f.sent.length + f.signed.length,0);
});
test('Drop: verifica fase, cuenta y precio exactos, sin aceptar condiciones públicas de respaldo', async t => {
  const f = fixture(t, resolveNetwork('base'));
  const native = '0x'+'ee'.repeat(20);
  const original = f.provider.call;
  let override = true, phase = 7n, root = witness[0], changed = false, claims = 0;
  f.provider.call = async tx => {
    const { name, args, fragment } = abi.parseTransaction(tx);
    const encode = v => abi.encodeFunctionResult(fragment, [v]);
    switch (name) {
      case 'mintPrice': return '0x';
      case 'getMintStats': return abi.encodeFunctionResult(fragment,[0,1,10]);
      case 'getActiveClaimConditionId': return encode(phase);
      case 'getClaimConditionById': return encode([0, 10, 2, 1, root, 3, native, '']);
      case 'verifyClaim':
        assert.equal(args[1], address);
        assert.equal(args[4], 3n);
        return encode(override);
      case 'claim':
        assert.equal(tx.from, address);
        assert.equal(tx.value, 3n);
        assert.equal(args[0], address);
        if (changed) phase++;
        claims++;
        return '0x';
      default: return original(tx);
    }
  };
  const run = (params = {}) => f.engine.runWithMonitoring({ ...f.request, mode:'safe',
    params: { ...f.request.params, proof: witness, limit: 2, ...params } });
  assert.equal((await run()).simulated.length, 1);
  override = false;
  assert.equal((await run()).simulated.length, 0);
  assert.equal((await run({proof:[]})).simulated.length, 0);
  assert.equal(claims, 1);
  await assert.rejects(run({preview:false}), /claim/);
  root = '0x'+'00'.repeat(32);
  assert.equal((await run()).simulated.length, 0);
  assert.equal((await run({proof:[],limit:0})).simulated.length, 1);
  Object.assign(f.request.params,{ publicDrop:true,proof:[],limit:0 });
  assert.equal((await f.send('0.1')).results.length,1);
  assert.equal(f.signed[0].to,contract);
  assert.equal(f.signed[0].value,3n);
  changed = true;
  assert.equal((await run({proof:[],limit:0})).simulated.length, 0);
  assert.equal(f.sent.length + f.signed.length, 2);
});
test('una prueba manual no se comparte entre wallets ni se descarta en espejo', async t => {
  const f = fixture(t, resolveNetwork('base'));
  const wallets = [...f.request.wallets, { address: '0x'+'3'.repeat(40) }];
  const result = await f.engine.filterWhitelistedWallets(wallets, {
    'verifyProof(address,bytes32[])': async () => true
  }, { proof: witness });
  assert.deepEqual(result.skipped.map(w => w.code), ['MISSING_ACCESS','MISSING_ACCESS']);
  await assert.rejects(f.engine.runMirrorMint({ contractAddress: contract, wallets, proof: witness }), /espejo/i);
});
test('contratos con distribuidor o fases: diagnóstico sin caer en mint directo', async t => {
  const { engine } = fixture(t, resolveNetwork('ethereum'));
  await assert.rejects(engine.readPrice({ getMintStats: async () => [0n, 10n, 100n] }, {}), /SeaDrop/);
  await assert.rejects(engine.readPrice({ getActiveClaimConditionId: async () => 0n }, {}), /claim/);
  const reader = { merkleRoot: async () => witness[0] };
  assert.equal((await engine.checkWalletWhitelist(address, reader)).code, 'MISSING_ACCESS');
});
test('prueba individual: un error, una ausencia o una prueba inválida no contaminan el lote', async t => {
  const { engine } = fixture(t, resolveNetwork('base'));
  const wallets = ['1','2','3','4','5'].map(x => ({ address: '0x' + x.repeat(40) }));
  const perWalletData = {
    [wallets[0].address]: { proof: witness },
    [wallets[1].address]: { proof: ['0x01'] },
    [wallets[2].address]: { proof: witness },
    [wallets[3].address]: { proof: witness }
  };
  const checked = [];
  const reader = {
    isWhitelisted: async () => true,
    'verifyProof(address,bytes32[])': async (who, proof) => {
      checked.push(who);
      assert.deepEqual(proof, witness);
      if (who === wallets[2].address) throw new Error('RPC');
      return who === address;
    }
  };
  const { usable, skipped } = await engine.filterWhitelistedWallets(wallets, reader, { perWalletData, proof: witness }, 1);
  assert.deepEqual(usable, [wallets[0]]);
  assert.deepEqual(skipped.map(x => x.code), ['INVALID_PROOF','UNVERIFIED','DENIED','MISSING_ACCESS']);
  assert.equal(checked.length, 3);
});

test('cupo dependiente de cantidad y prueba ausente no autorizan una ruta pública', async t => {
  const { engine } = fixture(t, resolveNetwork('polygon'));
  const reader = { 'canMint(address,uint256)': async (who, n) => who === address && n === 1 };
  assert.equal((await engine.checkWalletWhitelist(address, reader, { quantity: 1 })).hasWL, true);
  assert.equal((await engine.checkWalletWhitelist(address, reader, { quantity: 2 })).code, 'DENIED');
  assert.equal((await engine.checkWalletWhitelist(address, {}, { merkleRoot: witness[0] })).code, 'MISSING_ACCESS');
  assert.equal((await engine.checkWalletWhitelist(address, {}, { proof: witness })).code, 'UNVERIFIED');
});

test('la consulta de acceso de una wallet fallida no cancela las demás', async t => {
  const f = fixture(t, resolveNetwork('arbitrum'));
  f.engine.backendFetcher = { detectEndpoint: async () => ({}), fetchForWallet: async who => {
    if (who !== address) throw Error('sin respuesta');
    return { proof: witness };
  }};
  const original = f.provider.call;
  f.provider.call = async tx => {
    if (abi.parseTransaction(tx).name === 'verifyProof') return zeroPadValue('0x01',32);
    return original(tx);
  };
  const result = await f.engine.runWithMonitoring({ ...f.request, mode:'safe',
    wallets: [...f.request.wallets, { address: '0x'+'3'.repeat(40) }],
    params: { ...f.request.params, mintPageUrl: 'https://example.invalid' } });
  assert.equal(result.simulated.length, 1);
  assert.equal(result.skipped[0].code, 'UNVERIFIED');
  assert.equal(f.sent.length, 0);
});

test('direcciones públicas: vigilar y simular en distintas EVM, nunca acreditar el perfil de Monad', async t => {
  for (const key of ['ethereum', 'base', 'polygon', 'monad', 'sepolia', 'custom']) {
    const net = resolveNetwork(key, key === 'custom' ? custom : {});
    const f = fixture(t, net);
    f.flags.closed = 1;
    const result = await f.engine.runWithMonitoring(f.request);
    assert.equal(result.simulated.length, 1);
    assert.equal(f.calls[0].chainId, net.chainId);
    assert.equal(f.calls[0].type, 2);
    assert.equal(result.profileVerified, false);
    assert.equal(assess({ ...net, contract, quantity: 1, mode: 'watch' }, result).risk, 'review');
    assert.equal(f.sent.length, 0);
    assert.throws(() => previewWallets([address], { chainId: net.chainId, preview: false }, f.provider));
  }
});

test('ambos modelos de gas: la firma ficticia recibe red, precio y tipo exactos; el presupuesto no se excede', async t => {
  for (const legacy of [false, true]) {
    const f = fixture(t, resolveNetwork('custom', custom), legacy);
    await assert.rejects(f.send('0.000000275000000002'), /Presupuesto/);
    assert.equal(f.signed.length, 0);
    const result = await f.send('0.000000275000000003');
    assert.equal(result.results.length, 1);
    assert.equal(f.sent.length, 1);
    const [tx] = f.signed;
    assert.equal(tx.chainId, custom.chainId);
    assert.equal(tx.type, legacy ? 0 : 2);
    assert.equal(tx.gasPrice, legacy ? 1100000n : undefined);
    assert.equal(tx.maxFeePerGas, legacy ? undefined : 1100000n);
    assert.equal(tx.value, 3n);
  }
});

test('100 wallets: limita lecturas, aísla desconexiones y no repite simulaciones bajo saturación', async t => {
  const net = resolveNetwork('custom', custom);
  const f = fixture(t, net);
  const addresses = Array.from({ length: 100 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
  const wallets = previewWallets(addresses, { chainId: net.chainId, preview: true }, f.provider);
  const call = f.provider.call;
  const attempts = new Set();
  const checked = new Set();
  let reads = 0, peakReads = 0, active = 0, peak = 0, overloaded = 0;
  const yieldTurn = () => new Promise(resolve => setImmediate(resolve));
  f.provider.call = async tx => {
    const { name, args, fragment } = abi.parseTransaction(tx);
    if (name === 'isWhitelisted') {
      const initial = !checked.has(args[0]);
      checked.add(args[0]);
      if (initial) peakReads = Math.max(peakReads, ++reads);
      await yieldTurn();
      if (initial) reads--;
      if (BigInt(args[0]) === 13n) throw Object.assign(new Error('lectura interrumpida'), { code: 'ECONNRESET' });
      return abi.encodeFunctionResult(fragment, [true]);
    }
    if (name !== 'mint') return call(tx);
    assert.ok(!attempts.has(tx.from));
    attempts.add(tx.from);
    const concurrent = ++active;
    peak = Math.max(peak, concurrent);
    await yieldTurn();
    active--;
    if (concurrent > 12) {
      overloaded++;
      throw Object.assign(new Error('RPC saturado'), { code: 'SERVER_ERROR' });
    }
    return '0x';
  };
  f.engine.opts.maxConcurrency = 20;
  Object.assign(f.engine.config.parallel, { min_concurrent: 20, delay_between_batches_ms: 0 });
  const result = await f.engine.runWithMonitoring({ ...f.request, wallets });
  assert.equal(peakReads, 10);
  assert.equal(checked.size, 100);
  assert.equal(peak, 20);
  assert.ok(overloaded > 0 && overloaded < 36);
  assert.equal(result.errors.length, overloaded);
  assert.equal(attempts.size, 88); // 100 supply, 12 minted
  assert.equal(result.skipped.length, 12);
  assert.ok(result.skipped.some(w => w.reason === 'lectura interrumpida'));
  assert.equal(new Set([...result.simulated, ...result.errors, ...result.skipped].map(w => w.address)).size, 100);
  assert.equal(f.sent.length, 0);
  t.diagnostic(`100 direcciones: ${result.simulated.length} simuladas, ${overloaded} fallos RPC, 12 omitidas, 0 envíos`);
});

test('SIGKILL: libera el bloqueo del proceso y conserva el hash incierto sin reenviar', async t => {
  const { spawnSync } = require('node:child_process');
  const f = fixture(t, resolveNetwork('custom', custom), true);
  const pending = f.engine.pending;
  const scope = { address, contract, chainId: custom.chainId, quantity: 1, nonce: 7 };
  for (const reserved of [false, true]) {
    const child = spawnSync(process.execPath, ['-e', `
      const { Pending } = require('./src/mint/pending');
      const pending = new Pending(process.argv[1]);
      const scope = JSON.parse(process.argv[2]);
      pending.withWallet(scope, async () => {
        if (${reserved}) pending.reserve(scope, '${keccak256('0x01')}');
        process.kill(process.pid, 'SIGKILL');
      });
    `, pending.dir, JSON.stringify(scope)], { cwd: path.resolve(__dirname, '..'), timeout: 6000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr?.toString());
    if (!reserved) await pending.withWallet(scope, () => true);
  }
  const recovered = await f.send('1');
  assert.equal(recovered.pending[0].txHash, keccak256('0x01'));
  assert.equal(f.signed.length, 0);
  assert.equal(f.sent.length, 0);
  f.provider.getTransactionReceipt = async hash => ({ hash, status: 0 });
  assert.equal((await f.send('1')).recovered, true);
  assert.equal(pending.read(scope), null);
  await pending.withWallet(scope, () => true);
  assert.equal(f.signed.length, 0);
});

test('límite acumulado: separa redes y dos lotes no pueden gastar el mismo wei', () => {
  const { SessionLimit } = require('../src/mint/session-limit');
  const session = new SessionLimit();
  const cap = '0.000000000000000010';
  const first = session.authorize(1, cap, 7n);
  const second = session.authorize(1, cap, 7n);
  first(6n);
  assert.throws(() => first(2n), /superado/);
  assert.throws(() => second(5n), /superado/);
  assert.throws(() => session.authorize(1, '2', 1n), /límite/);
  assert.throws(() => session.authorize(1, cap, 5n), /excede/);
  second(4n);
  assert.equal(session.status(1).remainingWei, '0');
  assert.equal(session.status(143), null);
  session.authorize(143, cap, 10n)(10n);
});

test('firma ficticia: reserva exacta con gas incluso si el RPC no contesta, simulación sin consumo', async t => {
  const { SessionLimit } = require('../src/mint/session-limit');
  const session = new SessionLimit();
  const f = fixture(t, resolveNetwork('custom', custom), true);
  const cap = '0.000000275000000003';
  f.request.params.reserveCost = session.authorize(custom.chainId, cap, 275000000003n);
  await f.engine.runWithMonitoring(f.request);
  assert.equal(session.status(custom.chainId), null);
  f.provider.broadcastTransaction = async () => { throw new Error('timeout'); };
  const result = await f.send(cap);
  assert.equal(result.pending.length, 1);
  assert.equal(session.status(custom.chainId).remainingWei, '0');
  assert.equal(f.signed.length, 1);
});

test('si cambia el bytecode al firmar no se reserva saldo ni se firma', async t => {
  const f = fixture(t, resolveNetwork('custom', custom), true);
  const estimate = f.provider.estimateGas;
  f.provider.estimateGas = async tx => {
    f.provider.getCode = async () => '0x6001';
    return estimate(tx);
  };
  f.request.params.reserveCost = () => assert.fail('reserva prematura');
  const result = await f.send('1');
  assert.match(result.errors[0].error, /código del contrato cambió/);
  assert.equal(f.signed.length, 0);
});

test('no acredita un Transfer si ownerOf devuelve otro destinatario', async t => {
  const f = fixture(t, resolveNetwork('custom', custom), true);
  f.flags.owner = contract;
  const first = await f.send('1');
  assert.match(first.pending[0].reason, /propietario/);
  await f.send('1');
  assert.equal(f.signed.length, 1);
});

test('una wallet bloquea otros contratos de la misma red hasta resolver su intento', async t => {
  const { engine } = fixture(t, resolveNetwork('custom', custom), true);
  const scope = { chainId: custom.chainId, address, contract, nonce: 1, quantity: 1 };
  const other = { ...scope, contract: address };
  await engine.pending.withWallet(scope, async () => {
    await assert.rejects(engine.pending.withWallet(other, () => assert.fail()), /ocupada/);
    await engine.pending.withWallet({ ...other, chainId: 1 }, () => true);
    engine.pending.reserve(scope, '0x' + 'ab'.repeat(32));
  });
  await assert.rejects(engine.pending.withWallet(other, () => assert.fail()), /pendiente/);
});

test('RPC: descarta el nodo atrasado y cierra la conexión descartada', async () => {
  const { selectRpc } = require('../src/net/select-rpc');
  const closed = [];
  const net = resolveNetwork('custom', custom);
  const selected = await selectRpc(net, { ...custom, backupRpc: 'https://second.invalid' }, url => ({
    getNetwork: async () => net,
    getBlockNumber: async () => url === custom.rpc ? 100 : 111,
    destroy: () => closed.push(url)
  }), promise => promise);
  assert.equal(selected.block, 111);
  assert.deepEqual(closed, [custom.rpc]);
});

test('rechaza datos parciales, red cambiada, ERC-721 incompatible y wallet excluida antes de firmar', async t => {
  const f = fixture(t, resolveNetwork('custom', custom), true);
  f.flags.erc721 = false;
  await assert.rejects(f.send('1'), /ERC-721/);
  f.flags.erc721 = true;
  f.flags.allowed = false;
  assert.match((await f.send('1')).skipped[0].reason, /Fuera de la lista/);
  f.flags.allowed = true;
  f.provider.getBlock = async () => ({ baseFeePerGas: 1n });
  await assert.rejects(f.send('1'), /Gas sin verificar/);
  f.provider.getFeeData = async () => ({ maxFeePerGas: 1n, gasPrice: 1n });
  await assert.rejects(f.send('1'), /Gas sin verificar/);
  f.flags.chain = 1;
  await assert.rejects(f.send('1'), /Discordancia de red/);
  assert.deepEqual(f.signed, []);
});
