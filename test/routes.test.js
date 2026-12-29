'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {ethers}=require('ethers');
const {MintEngine,validateQuantity}=require('../src/mint/mint-engine');
const {priceLimit,previewWallets}=require('../src/mint/validation');
const A='0x'+'1'.repeat(40), B='0x'+'2'.repeat(40), C='0x'+'3'.repeat(40);
const url='https://opensea.io/collection/demo';

test('apertura con permisos: cada simulación usa su prueba recién obtenida, nunca mint público',async()=>{
  let open=false;
  const sent=[],requested=[];
  const proofs={[A]:'0x'+'a'.repeat(64),[B]:'0x'+'b'.repeat(64)};
  const provider={
    getNetwork:async()=>({chainId:8453n}),getCode:async()=>'0x1234',
    getBalance:async()=>1000000n,estimateGas:async()=>21000n,getTransactionCount:async()=>0,
    call:async tx=>{if(tx.from)sent.push(tx);return '0x'}
  };
  const engine=new MintEngine({networkConfig:{chainId:8453,currency:'ETH'},provider,
    backendFetcher:{async fetchForWallet(address,endpoint,{fresh}){
      assert.ok(open&&fresh);
      requested.push(address);
      return {proof:[proofs[address]]};
    }}});
  engine.verifyCollection=async()=>{};
  engine.readPrice=async()=>0n;
  engine.computeGasConfig=async()=>({gasPrice:1n,gasLimit:50000n});
  engine.checkMintAvailability=async()=>({wait:!open,available:open,reason:open?'Abierta':'Cerrada'});
  engine.waitForMint=async()=>{open=true;return {available:true}};
  engine.checkWalletWhitelist=async(address,_,local)=>({hasWL:local.proof?.[0]===proofs[address]});
  const wallets=[A,B].map(address=>({address,wallet:{address,provider}}));
  const result=await engine.runWithMonitoring({mode:'watch',quantity:2,wallets,
    params:{preview:true,contract:C,accessEndpoint:{url:'https://example.invalid/permissions'}}});
  assert.deepEqual(requested.sort(),[A,B]);
  assert.equal(result.simulated.length,2,JSON.stringify(result.errors));
  assert.equal(sent.length,2);
  const abi=new ethers.Interface(['function mint(uint256,bytes32[])']);
  for(const tx of sent)assert.equal(tx.data,abi.encodeFunctionData('mint',[2,[proofs[tx.from]]]));
});

// Use the actual route callbacks without initializing dotenv, the server, RPC or signers.
function harness(){
  const routes=new Map(), calls=[], events=[];
  const backendFetcher={cfg:{custom_endpoint:'https://example.invalid/permissions'},
    async fetchForWallet(address,endpoint,options){
      calls.push({address,endpoint,options});
      if(address===B)throw Error('offline');
      return {proof:['0x'+'a'.repeat(64)]};
    }};
  const engine=new MintEngine({networkConfig:{chainId:8453},backendFetcher,
    provider:{getNetwork:async()=>({chainId:8453n}),getCode:async()=>'0x1234'}});
  engine.verifyCollection=async nft=>assert.ok([C,A].includes(nft.target));
  engine.runWithMonitoring=async({params,wallets,quantity})=>{
    assert.equal(params.preview,true);
    assert.equal(params.contract,C);
    if(params.accessEndpoint)await engine.loadWalletAccess(wallets,params,params.accessEndpoint);
    return engine.filterWhitelistedWallets(wallets,{
      'verifyProof(address,bytes32[])':async(address,proof)=>address===A&&proof[0]==='0x'+'a'.repeat(64)
    },params,quantity);
  };
  const state={engine,backendFetcher,networkKey:'base',network:{chainId:8453,currency:'ETH'},
    wallets:{wallets:[{address:A},{address:B}]},
    opensea:{getCollectionInfo:async()=>({contracts:[{chain:'base',address:C}]})}};
  const code=fs.readFileSync(require.resolve('../server.js'),'utf8');
  const cut=(from,to)=>code.slice(code.indexOf(from),code.indexOf(to,code.indexOf(from)));
  vm.runInNewContext(cut('const { discover: discoverLink','// ---- Discovery')+
    cut("app.post('/api/mint'","app.post('/api/stop'"),{
    app:{post:(path,handler)=>routes.set(path,handler)},state,ethers,URL,priceLimit,previewWallets,
    validateQuantity,require:require('node:module').createRequire(require.resolve('../server.js')),
    emit(){},broadcast:(name,value)=>{if(name==='run-complete')events.push(value)},
    paperResult:(_,r)=>r,sessionLimit:{status:()=>null}
  });
  async function post(path,body){
    const res={code:200,status(n){this.code=n;return this},json(value){this.body=value}};
    await routes.get('/api/'+path)({body},res);
    await new Promise(resolve=>setImmediate(resolve));
    return res;
  }
  return {state,post,calls,events};
}
test('enlaces → compatibilidad → simulación con permisos independientes y fallo parcial',async()=>{
  const {post,calls,events}=harness();
  assert.equal((await post('links',{url,chainId:8453})).body.contracts[0],C);
  assert.equal((await post('scrape',{url})).body.params.contract,C);
  assert.equal(calls.length,0);
  assert.equal((await post('mint',{url,chainId:8453,preview:true,manual:{price:'0'}})).code,200);
  assert.deepEqual(calls.map(c=>c.address),[A,B]);
  assert.ok(calls.every(c=>c.options.fresh&&c.endpoint.url==='https://example.invalid/permissions'));
  assert.equal(events[0].usable[0].address,A);
  assert.equal(events[0].skipped[0].address,B);
  assert.equal(events[0].skipped[0].code,'UNVERIFIED');
});
test('red, ambigüedad y falta de API impiden consultar permisos',async()=>{
  const {post,state,calls,events}=harness();
  assert.equal((await post('links',{url,chainId:1})).code,409);
  state.opensea.getCollectionInfo=async()=>({contracts:[C,A].map(address=>({address,chain:'base'}))});
  assert.equal((await post('scrape',{url})).code,400);
  await post('mint',{url,chainId:8453,manual:{price:'0'}});
  assert.match(events[0].error,/contrato/);
  state.backendFetcher.cfg.custom_endpoint=null;
  assert.equal((await post('mint',{chainId:8453,manual:{contract:C,price:'0',individualAccess:true}})).code,400);
  assert.equal(calls.length,0);
});
