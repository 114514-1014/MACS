'use strict';
const fs=require('node:fs'), path=require('node:path');
const {createHash}=require('node:crypto');
const {connectionStore}=require('./connection-profile');
const {childEnv,ids}=require('./client-runtime');
const {deepSeekEnv,miniMaxModels}=require('./gpt-provider');
const kimi=require('./kimi-kap');
const prefix='custom_provider:minimax-2/';
const wire={chat:'openai-completions',messages:'anthropic-messages',responses:'openai-responses'};
const dshValue=id=>JSON.stringify(['macs-dsh',id]);
const knownDsh=id=>/^(?:deepseek[-/])?(?:deepseek-)?(?:v4(?:\.1)?-)?(?:flash|pro)$/i.test(id)&&/deepseek/i.test(id);
function options(member,meta,efforts) {
  if(meta?.mode!=='custom')return null;
  return meta.models.map(id=>{
    switch(member.kind){
      case 'dsh':return {value:dshValue(id),label:id,efforts:knownDsh(id)&&meta.protocol==='chat'?efforts:[]};
      case 'mcode':return {value:prefix+id,label:id,efforts:miniMaxModels[id]?efforts:[]};
      case 'kimi':return {...kimi.option(id),value:id,label:id,efforts:kimi.option(id)?.efforts||[]};
      case 'codex':return {value:id,label:id,efforts:/(^|\/)(gpt-|o[134](?:-|$))/i.test(id)?efforts:[]};
    }
  });
}
function bindings(dir){
  const stores=Object.fromEntries(Object.keys(ids).map(k=>[k,connectionStore(dir,k)]));
  // Deduplicate metadata reads within a single synchronous snapshot. Never cache a decrypted key.
  const cache=new Map();
  function info(m,check=false) {
    const store=stores[m.kind];
    if(!store)return null;
    const key=m.kind+(check?'+':'');
    if(!cache.size)queueMicrotask(()=>cache.clear());
    if(!cache.has(key))cache.set(key,store.status(check));
    return cache.get(key);
  }
  function account(m) {
    let result;
    try{result=stores[m.kind]?.active();}
    catch{throw Error('请在「设置 → 服务连接」中检查 '+ids[m.kind]+' 的客户端及密钥。');}
    if((result?.version||'default')!==info(m)?.version)throw Error('服务连接刚刚变更，请重新发送。');
    if(!result?.client||!result.entry)throw Error('请先在「服务连接」中接入本群成员。');
    return result;
  }
  function setting(m){
    const meta=info(m);
    if(!meta?.linked)return m.id;
    // Retain model choices separately for each API endpoint and wire protocol.
    const fingerprint=createHash('sha256').update(JSON.stringify([meta.mode,meta.protocol,meta.endpoint])).digest('hex').slice(0,20);
    return m.id+'@'+fingerprint;
  }
  return {info,account,setting};
}
// Version-scoped agent homes cannot accidentally resume a different provider's CLI session.
function home(dir,account){return path.join(dir,'agents',account.version.replaceAll('-','').slice(0,16));}
function dshLaunch(dir,account,patch,mode) {
  const env=childEnv(dir,'dsh');
  env.DSH_PERMISSION_MODE=mode==='write'?'workspace-write':'read-only';
  if(account.mode!=='custom')return {env:deepSeekEnv(env,account),patch};
  const models=account.models.map(id=>({id,reasoningEfforts:knownDsh(id)&&account.protocol==='chat'?
    {off:null,low:'low',high:'high',max:'max'}:false}));
  const id='macs-dsh';
  const data=[{id:'acp',config:{provider:id,model:account.models[0]}},
    {id:'llm-pi-ai',config:{providers:{[id]:{api:wire[account.protocol],apiKeyEnv:'MACS_DSH_KEY',baseURL:account.endpoint,models}}}},
    {id:'credentials',disabled:false}];
  const file=path.join(env.DSH_HOME,'macs-acp.json');
  fs.writeFileSync(file,JSON.stringify(data)+'\n',{mode:0o600});
  env.MACS_DSH_KEY=account.key;
  return {env,patch:file};
}
function mcodeLaunch(dir,model,account) {
  const env=childEnv(dir,'mcode');
  // MiniMax nests SQLite backup filenames deeply on Windows. Keep the private root short.
  const home=env.MINIMAX_DATA_DIR=path.join(dir,'m');
  env.MCODE_PROVIDER_API_KEY=account.key;
  const models=account.mode==='official'?miniMaxModels:Object.fromEntries(account.models.map(id=>[id,miniMaxModels[id]||{
    name:id,configuration_source:'discovered',enabled:true,attachment:false,
    modalities:{input:['text'],output:['text']},reasoning:false
  }]));
  if(!model.startsWith(prefix)||!Object.hasOwn(models,model.slice(prefix.length)))throw Error('请重新选择 MiniMax 模型。');
  const config={defaultModel:model,custom_provider:{'minimax-2':{
    name:'MACS MiniMax',kind:'custom',enabled:true,api:wire[account.protocol],
    options:{baseURL:account.endpoint,authMode:'api-key',apiKey:'${MCODE_PROVIDER_API_KEY}'},models}}};
  fs.mkdirSync(home,{recursive:true});
  fs.writeFileSync(path.join(home,'config.yaml'),JSON.stringify(config,null,2)+'\n',{mode:0o600});
  return {model,env};
}
module.exports={bindings,home,options,dshLaunch,mcodeLaunch,childEnv,prefix};
