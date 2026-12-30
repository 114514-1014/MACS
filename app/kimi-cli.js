'use strict';
// Use the same KAP protocol as the desktop, in an isolated profile. The token
// printed by --json is per launch, held in memory and never sent to the renderer.
const fs=require('node:fs'),path=require('node:path');
const {spawn,fork}=require('node:child_process');
const {createInterface}=require('node:readline');
const {childEnv,gitBash}=require('./client-runtime');
const {fail}=require('./connection-profile');

function config(account) {
  const {catalog,option}=require('./kimi-kap');
  const names=account.models.length?account.models:catalog.map(o=>o.value);
  const type={chat:'openai',messages:'anthropic',responses:'openai_responses'}[account.protocol];
  const q=JSON.stringify;
  const rows=['default_model = '+q('macs/'+names[0]),'[providers.macs]',
    'base_url = '+q(account.endpoint),'type = '+q(type),'api_key_env = "MACS_KIMI_API_KEY"'];
  for(const id of names){
    const info=option(id);
    rows.push('[models.'+q('macs/'+id)+']','provider = "macs"','model = '+q(id),
      'max_context_size = '+((info?.contextK||128)*1024));
    if(info?.efforts.length)rows.push('support_efforts = '+q(info.efforts));
    if(info)rows.push('capabilities = ["image_in"]');
  }
  return rows.join('\n')+'\n';
}
// A short-lived supervisor owns the native process. If Windows terminates the
// chat engine directly, the IPC disconnect still closes our Kimi server.
if(require.main===module && process.send){
  const child=spawn(process.argv[2],['web','--port','0','--json','--no-open'],{
    cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','ignore']});
  const stop=()=>{try{if(child.exitCode===null)child.kill();}catch{}};
  process.once('disconnect',stop);
  process.on('message',m=>{if(m==='close')stop();});
  child.on('error',()=>process.exit(1));
  child.on('close',()=>process.exit(0));
  createInterface({input:child.stdout}).once('line',line=>{
    try {
      const {origin,token,kimi_agent_protocol_version:version}=JSON.parse(line);
      if(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)||typeof token!=='string'||!/^[!-~]{8,4096}$/.test(token)||
        !/^1\./.test(version)||!process.connected)throw Error();
      process.send({origin,token});
    } catch {stop();}
  });
}
async function launch(entry,base,dir,account,signal) {
  signal?.throwIfAborted();
  const env=childEnv(base,'kimi');
  const bash=gitBash(dir);
  if(!bash)throw fail('dependency');
  env.KIMI_SHELL_PATH=bash;
  env.PATH=[path.dirname(bash),env.PATH].join(path.delimiter);
  if(account){
    env.MACS_KIMI_API_KEY=account.key;
    const file=path.join(env.KIMI_CODE_HOME,'config.toml');
    fs.writeFileSync(file,config(account),{mode:0o600});
  }
  const worker=fork(__filename,[entry],{cwd:env.HOME,env,windowsHide:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
  const done=new Promise(resolve=>{worker.once('exit',resolve);worker.once('error',resolve);});
  function close(){if(worker.connected)worker.send('close',()=>{});return done;}
  const connection=await new Promise((resolve,reject)=>{
    let settled=false;
    const finish=data=>{
      if(settled)return;
      settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(data)resolve(data);
      else close().then(()=>reject(signal?.aborted?signal.reason:fail('kap')));
    };
    const abort=()=>finish(null);
    const timer=setTimeout(abort,35000);
    signal?.addEventListener('abort',abort,{once:true});
    worker.once('message',finish);worker.once('error',abort);worker.once('exit',abort);
  });
  return {...connection,close};
}
module.exports={launch,config};

