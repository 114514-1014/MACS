'use strict';
// The endpoint, client identity, model list and key are a single protected binding.
// UI status reads never need to decrypt or return the secret. Keep prior daily
// credentials separate so changing a URL can never borrow a different service's key.
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),dns=require('node:dns'),https=require('node:https');
const {randomUUID}=require('node:crypto');
const {protect}=require('./gpt-provider');
const {ids,locate,gitBash,validInstall}=require('./client-runtime');
const official=Object.freeze({
  codex:{endpoint:'https://api.openai.com/v1',protocol:'responses',protocols:['responses']},
  dsh:{endpoint:'https://api.deepseek.com',protocol:'deepseek',protocols:['chat','messages','responses']},
  mcode:{endpoint:'https://api.minimax.cn/anthropic',protocol:'messages',protocols:['messages','chat']},
  kimi:{endpoint:'https://api.moonshot.cn/v1',protocol:'chat',protocols:['chat','messages','responses']}
});
const fail=(code,status=400)=>Object.assign(Error(code),{setupCode:code,status});
const validKey=key=>typeof key==='string'&&/^[\x21-\x7E]{8,1024}$/.test(key);
const validModel=id=>typeof id==='string'&&/^[a-z0-9][a-z0-9._:@+/-]{0,139}$/i.test(id)&&
  !id.includes('..')&&!id.includes('//')&&!id.endsWith('/')&&!Object.hasOwn(Object.prototype,id);
function endpoint(value,protocol) {
  if(typeof value!=='string'||value.length>400||!/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._~/-]*)?$/i.test(value)
      ||value.includes('..')||value.includes('/./'))throw fail('address');
  let u;try{u=new URL(value);}catch{throw fail('address');}
  if(!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(u.hostname)||
     /(?:^|\.)(?:local|internal|localhost|lan|onion|home|invalid)$/i.test(u.hostname)||
     net.isIP(u.hostname)||u.pathname.includes('//'))throw fail('address');
  let p=u.pathname.replace(/\/+$/,'');
  if(/\/(?:chat\/completions|responses|messages|models|completions)$/i.test(p))throw fail('base');
  // OpenAI-compatible roots conventionally expose /v1. The Messages SDK appends /v1 itself.
  if(protocol==='messages')p=p.replace(/\/v1$/,'');
  else if(!p)p='/v1';
  return u.origin+p;
}
function target(kind,input) {
  const c=official[kind];
  if(!Object.hasOwn(official,kind))throw fail('unsupported');
  if(input.mode==='official')return {mode:'official',endpoint:c.endpoint,protocol:c.protocol,models:[]};
  if(input.mode!=='custom'||!c.protocols.includes(input.protocol))throw fail('protocol');
  return {mode:'custom',endpoint:endpoint(input.endpoint,input.protocol),protocol:input.protocol};
}
function profile(kind,input) {
  const c=target(kind,input);
  if(c.mode==='official')return c;
  if(!Array.isArray(input.models)||input.models.length<1||input.models.length>40||input.models.some(x=>!validModel(x)))throw fail('models');
  return {...c,models:[...new Set(input.models)]};
}
const sameTarget=(a,b)=>a?.endpoint===b?.endpoint&&a?.mode===b?.mode&&a?.protocol===b?.protocol;
function connectionStore(dir,kind) {
  if(!Object.hasOwn(ids,kind))throw fail('unsupported');
  const file=path.join(dir,'connection-'+kind+'.dpapi');
  function record() {
    try {
      const item=JSON.parse(fs.readFileSync(file,'utf8'));
      if(item.kind!==kind||!/^[a-f0-9-]{36}$/.test(item.version)||typeof item.blob!=='string'||!item.blob||
         !/^(managed|local|home|desktop|profile|next|npm|system)$/.test(item.client?.source)||
         !/^(?:local|[0-9][0-9a-z.-]{0,55})$/i.test(item.client.version)||!/^\d+-\d+$/.test(item.client.stamp))throw Error();
      const {source,version,stamp,installation}=item.client;
      if(installation!==undefined&&(source!=='managed'||!validInstall(kind,installation)))throw Error();
      const meta={kind,version:item.version,client:{source,version,stamp,...(installation?{installation}:{})},...profile(kind,item)};
      return {meta,blob:item.blob};
    } catch(e){if(e.code==='ENOENT')return null;throw fail('invalid');}
  }
  function issue(meta) {
    if(!meta)return 'setup';
    const found=locate(dir,kind,meta.client.source,meta.client.installation);
    if(!found||kind==='kimi'&&!gitBash(dir))return 'missing';
    if(found.version!==meta.client.version||found.stamp!==meta.client.stamp)return 'changed';
    return null;
  }
  function status(check=true) {
    try{
      const meta=record()?.meta;
      return meta?{...meta,linked:true,issue:check?issue(meta):null}:
        {kind,version:'default',mode:'none',linked:false,issue:'setup'};
    }catch{return {kind,version:'invalid',mode:'none',linked:true,issue:'invalid'};}
  }
  function open(stored) {
    if(!stored)throw fail('key');
    try {
      const account=JSON.parse(protect(Buffer.from(stored.blob,'base64'),true).toString('utf8'));
      if(!validKey(account.key)||JSON.stringify(account.meta)!==JSON.stringify(stored.meta))throw Error();
      return account.key;
    }catch{throw fail('invalid');}
  }
  function secret(input,config) {
    const key=typeof input.key==='string'?input.key.trim():'';
    if(key){if(!validKey(key))throw fail('key');return key;}
    const prev=record();
    if(input.reuse===true&&prev?.meta.version===input.version&&sameTarget(prev?.meta,config))return open(prev);
    throw fail('key');
  }
  function save(input,client) {
    if(input.version!==status(false).version)throw fail('conflict',409);
    if(input.action==='reset') {
      try{fs.unlinkSync(file);}catch(e){if(e.code!=='ENOENT')throw fail('storage');}
      return;
    }
    const config=profile(kind,input),key=secret(input,config);
    if(config.models.some(id=>id.includes(key)))throw fail('models');
    if(config.endpoint.includes(key))throw fail('address');
    const meta={kind,version:randomUUID(),client:{source:client.source,version:client.version,stamp:client.stamp,...(client.installation?{installation:client.installation}:{})},...config};
    if(issue(meta))throw fail('changed',409);
    const tmp=file+'.'+meta.version+'.tmp';
    try{
      const blob=protect(Buffer.from(JSON.stringify({meta,key}))).toString('base64');
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(tmp,JSON.stringify({...meta,blob}),{flag:'wx',mode:0o600});
      fs.renameSync(tmp,file);
    }catch{throw fail('storage');}
    finally{try{fs.unlinkSync(tmp);}catch{}}
  }
  function active() {
    const r=record();
    if(issue(r?.meta))throw fail('recheck');
    return {...r.meta,key:open(r),entry:locate(dir,kind,r.meta.client.source,r.meta.client.installation).entry};
  }
  return {status,save,active,secret};
}
// Never follow a redirect with an Authorization header. Check the actual DNS result
// selected for this request rather than resolving a host twice.
const local=new net.BlockList();
for(const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.168.0.0',16],['198.18.0.0',15],['224.0.0.0',3]])local.addSubnet(ip,prefix);
function publicLookup(host,opts,cb) {
  dns.lookup(host,{all:true,verbatim:true},(error,list)=>{
    if(error)return cb(error);
    const allowed=list.filter(r=>r.family===4?!local.check(r.address):/^[23][0-9a-f]{3}:/i.test(r.address));
    if(!allowed.length)return cb(fail('address'));
    if(opts.all)return cb(null,allowed);
    cb(null,allowed[0].address,allowed[0].family);
  });
}
function parseModels(body,key) {
  let j;try{j=JSON.parse(body);}catch{throw fail('listing');}
  const rows=[j?.data,j?.models,j?.items,j].find(Array.isArray)||[];
  const result=[...new Set(rows.map(v=>typeof v==='string'?v:v?.id||v?.model).filter(v=>validModel(v)&&!v.includes(key)))].slice(0,1200);
  if(!result.length)throw fail('listing');
  return result;
}
async function discover(kind,input,store) {
  const config=target(kind,input);
  if(config.mode!=='custom')throw fail('request');
  const key=store.secret(input,config);
  const messages=config.protocol==='messages';
  const url=config.endpoint+(messages?'/v1/models':'/models');
  if(url.includes(key))throw fail('address');
  const headers={Accept:'application/json',...(messages?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:'Bearer '+key})};
  return new Promise((resolve,reject)=>{
    const req=https.get(url,{headers,lookup:publicLookup,agent:false,signal:AbortSignal.timeout(12000)},res=>{
      if(res.statusCode!==200){res.destroy();return reject(fail([401,403].includes(res.statusCode)?'auth':'listing'));}
      let bytes=0;const chunks=[];
      res.on('data',b=>{if((bytes+=b.length)>2097152){reject(fail('listing'));res.destroy();return;}chunks.push(b);});
      res.on('error',()=>reject(fail('listing')));
      res.on('aborted',()=>reject(fail('listing')));
      res.on('end',()=>{try{resolve(parseModels(Buffer.concat(chunks).toString('utf8'),key));}catch(e){reject(e);}});
    });
    req.on('error',e=>reject(fail(e.setupCode==='address'?'address':'listing')));
  });
}
module.exports={connectionStore,official,profile,discover,parseModels,validModel,fail};

