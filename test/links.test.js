'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { discover, publicIP } = require('../src/mint/links');
const a = '0x'+'1'.repeat(40), b = '0x'+'2'.repeat(40);
test('OpenSea usa el slug público y conserva todas las candidatas de la red elegida',async()=>{
  const api={getCollectionInfo:async slug=>{
    assert.equal(slug,'demo');
    return {contracts:[{address:a,chain:'base'},{address:b,chain:'base'},{address:a,chain:'ethereum'}]};
  }};
  const r=await discover('https://opensea.io/collection/demo?secret=ignored',
    {...engine,verifyCollection:async()=>{}},()=>assert.fail(),api);
  assert.deepEqual(r.contracts,[a,b]);
  assert.equal(r.networkExplicit,true);
  await assert.rejects(discover('https://opensea.io/collection/demo',engine,()=>assert.fail(),
    {getCollectionInfo:async()=>({contracts:[{address:a,chain:'unknown'}]})}),/red/);
});
const engine = { verifyProviderNetwork:async()=>8453, provider:{ getCode:async()=> '0x1234' },
  async verifyCollection(c) { if(c.target===b) throw Error('ERC20'); } };
test('URL de colección: red, plataforma y contrato sin pedir la página', async()=>{
  for(const [path,name] of [['opensea.io/assets/base/','OpenSea'],['thirdweb.com/base/','thirdweb'],
    ['zora.co/collect/base:','Zora'],['magiceden.io/item-details/base/','Magic Eden']]){
    const r=await discover('https://'+path+a+'/1',engine,async()=>assert.fail());
    assert.equal(r.platform,name);
    assert.deepEqual(r.contracts,[a]);
  }
  await assert.rejects(discover('https://opensea.io/assets/ethereum/'+a,engine),/Ethereum/);
});
test('página pública: sin query, sin direcciones sueltas, duplicados ni tokens ajenos',async()=>{
  const r=await discover('https://app.manifold.xyz/c/demo?utm_source=test#abc',{...engine,provider:{getCode:async x=>x===b?'0x':'0x1234'}},u=>{
    assert.equal(u.href,'https://app.manifold.xyz/c/demo');
    return JSON.stringify({chainId:8453,contractAddress:a,creatorContractAddress:b,owner:b});
  });
  assert.equal(r.platform,'Manifold');
  assert.deepEqual(r.contracts,[a]);
  await assert.rejects(discover('https://example.org',engine,()=>JSON.stringify({contractAddress:b})),/ERC-721/);
  const mixed=await discover('https://opensea.io.example.org/mint',{...engine,verifyCollection:async()=>{}},
    ()=>`<a href="https://basescan.org/address/${a}">NFT</a> {"nftContract":"${b}"}`);
  assert.equal(mixed.platform,'Sitio independiente');
  assert.deepEqual(new Set(mixed.contracts),new Set([a,b]));
});
test('rechaza destinos privados y redes ambiguas',async()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','::1','100.64.0.1','192.168.1.2']) assert(!publicIP(ip));
  for(const url of ['http://example.org','https://user@example.org','https://localhost','https://127.1','https://example.org:3000']) await assert.rejects(discover(url,engine,()=>assert.fail()),/HTTPS/);
  await assert.rejects(discover('https://example.org',engine,()=>`{"chainId":1,"contractAddress":"${a}"}`),/Ethereum/);
});
