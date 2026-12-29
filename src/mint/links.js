'use strict';
const https = require('node:https');
const dns = require('node:dns').promises;
const ip = require('ipaddr.js');
const { ethers } = require('ethers');
const { NETWORKS } = require('../net/networks');
function linkError(message) { return Object.assign(new Error(message),{name:'LinkError'}); }

const platforms = {
  'opensea.io':'OpenSea', 'thirdweb.com':'thirdweb', 'manifold.xyz':'Manifold',
  'zora.co':'Zora', 'magiceden.io':'Magic Eden', 'magiceden.us':'Magic Eden',
  'premint.xyz':'PREMINT', 'mint.fun':'mint.fun', 'blur.io':'Blur'
};
const explorers = {'etherscan.io':1,'basescan.org':8453,'polygonscan.com':137,
  'arbiscan.io':42161,'monadscan.com':143,'explorer.zora.energy':7777777};
const networks = Object.values(NETWORKS);
const aliases = new Map(networks.flatMap(n=>[[n.key,n.chainId],[String(n.chainId),n.chainId]]));
for (const [key,id] of Object.entries({eth:1,mainnet:1,base:8453,arb:42161,matic:137,zora:7777777,op:10})) aliases.set(key,id);

function publicIP(address) {
  return ip.IPv4.isValid(address) && ip.parse(address).range()==='unicast' &&
    !/^(?:192\.0\.0|192\.88\.99|198\.18|198\.19)\./.test(address);
}

async function page(url) {
  // Pin the validated IPv4 address, retaining the original TLS hostname. No redirects.
  const address = (await dns.resolve4(url.hostname)).find(publicIP);
  if (!address) throw Error();
  return new Promise((resolve,reject)=>{
    const req = https.get(url,{agent:false,family:4,lookup:(_h,_opts,cb)=>cb(null,address,4),
      signal:AbortSignal.timeout(8000),headers:{Accept:'text/html, application/json'}},res=>{
      if (res.statusCode!==200 || !/^(text\/html|application\/json)\b/i.test(res.headers['content-type']||'')) {
        res.destroy(); return reject(Error());
      }
      const chunks=[];
      let bytes=0;
      res.on('data',chunk=>{
        bytes+=chunk.length;
        if (bytes>2_000_000) res.destroy(Error());
        else chunks.push(chunk);
      });
      res.on('error',reject);
      res.on('end',()=>resolve(Buffer.concat(chunks).toString()));
    });
    req.on('error',reject);
  });
}

async function discover(raw, engine, load=page, openSea=null) {
  const invalid='Usá un enlace HTTPS público sin credenciales ni puertos especiales.';
  if (typeof raw!=='string'||raw.length>2048||!URL.canParse(raw)) throw linkError(invalid);
  const url=new URL(raw);
  const host=url.hostname;
  if (url.protocol!=='https:'||url.port||url.username||url.password||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)||host.endsWith('.local')) throw linkError(invalid);
  const platform=Object.entries(platforms).find(([domain])=>host===domain||host.endsWith('.'+domain))?.[1] || 'Sitio independiente';
  const chainId=await engine.verifyProviderNetwork();
  const ids=new Set(), addresses=new Set();
  function add(value,id) {
    if(id) ids.add(id);
    if(ethers.isAddress(value)&&value!==ethers.ZeroAddress) addresses.add(ethers.getAddress(value));
    if(addresses.size>8) throw linkError('Demasiados contratos. Usá el enlace de una colección específica.');
  }
  url.hash=''; url.search='';
  const path=decodeURIComponent(url.pathname);
  const slug=platform==='OpenSea' && /^\/collection\/([a-z0-9_-]{1,150})\/?$/i.exec(path)?.[1];
  if(slug && openSea){
    let info;
    try { info=await openSea.getCollectionInfo(slug); }
    catch { /* Public HTML may be available when the API is unavailable. */ }
    if(info){
      for(const item of info.contracts){
        const id=aliases.get(String(item.chain).toLowerCase());
        if(id===chainId) add(item.address,id);
      }
      if(!addresses.size) throw linkError('OpenSea: no hay contrato válido para la red conectada.');
    }
  }
  for(const m of path.matchAll(/\/([\w-]+)[/:](0x[\da-f]{40})(?![\da-f])/gi)){
    const id=aliases.get(m[1].toLowerCase()) || explorers[host];
    if(id && !slug) add(m[2],id);
  }
  if(!addresses.size){
    let body;
    try { body=await load(url); }
    catch { throw linkError(`${platform}: página inaccesible. Usá el enlace final o el contrato oficial.`); }
    body=body.replaceAll('\\"','"').replaceAll('\\/','/').replaceAll('&quot;','"');
    for(const m of body.matchAll(/["']chainId["']\s*:\s*["']?(0x[\da-f]+|\d+)/gi)) ids.add(Number(m[1]));
    for(const m of body.matchAll(/["'](?:creatorContractAddress|contractAddress|nftContract|collectionAddress|tokenAddress|contract)["']\s*:\s*["'](0x[\da-f]{40})["']/gi)) add(m[1]);
    for(const m of body.matchAll(/https:\/\/([\w.-]+)\/(?:address|token)\/(0x[\da-f]{40})(?![\da-f])/gi)){
      if(Object.hasOwn(explorers,m[1])) add(m[2],explorers[m[1]]);
    }
  }
  if(ids.size>1) throw linkError(`${platform}: aparecen varias redes. Usá un enlace específico de la colección.`);
  const [id]=ids;
  if(id!==undefined && id!==chainId) throw linkError(`${platform}: el enlace indica ${networks.find(n=>n.chainId===id)?.name||`red ${id}`}. Revisá la red conectada.`);
  const contracts=[];
  for(const address of addresses){
    if(await engine.provider.getCode(address)==='0x') continue;
    const nft=new ethers.Contract(address,['function supportsInterface(bytes4) view returns (bool)'],engine.provider);
    try { await engine.verifyCollection(nft); }
    catch { throw linkError(`${platform}: no se pudo confirmar ERC-721 para todas las direcciones. Verificá el contrato oficial.`); }
    contracts.push(address);
  }
  return {platform,chainId,networkExplicit:ids.size===1,contracts};
}
module.exports={discover,publicIP};
