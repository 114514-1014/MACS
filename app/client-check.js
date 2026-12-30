'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {createRequire}=require('node:module');
const {childEnv}=require('./client-runtime');
const failed=()=>Object.assign(new Error('Client check failed'),{clientCode:'check'});
function run(args,cwd,env,signal,acp=false) {
  return new Promise((resolve,reject)=>{
    let done=false,passed=false,out='',err='',session;
    const child=spawn(process.execPath,args,{cwd,env,windowsHide:true,signal,stdio:['pipe','pipe','pipe']});
    const timer=setTimeout(()=>finish(false),45000);
    function finish(ok) {
      if (done) return; done=true;passed=ok;clearTimeout(timer);
      if (child.exitCode===null && !child.killed) {
        child.stdin.end();
        try{child.kill();}catch{}
      }
    }
    child.on('error',()=>finish(false));
    // Wait for Windows to close the executable, native modules and pipes before
    // updating the install pointer or cleaning up the temporary check directory.
    child.on('close',code=>{
      if(!done)finish(!acp&&code===0);
      if (signal.aborted) return reject(signal.reason);
      if (!passed && process.env.MACS_INSTALL_DIAGNOSTICS==='1') console.error('client check',err.slice(-1200));
      passed?resolve(out):reject(failed());
    });
    child.stderr.on('data',chunk=>{err=(err+chunk).slice(-1500);});
    child.stdin.on('error',()=>{});
    if (!acp) {
      child.stdout.on('data',chunk=>{out=(out+chunk).slice(-65536);});
      child.stdin.end();return;
    }
    const rpc=(id,method,params)=>child.stdin.write(JSON.stringify({id,jsonrpc:'2.0',method,params})+'\n');
    createInterface({input:child.stdout}).on('line',line=>{
      if (done) return;
      let j;try{j=JSON.parse(line);}catch{return;}
      if (j.error || j.method==='session/request_permission') return finish(false);
      const result=j.result;
      if (!result) return;
      if(j.id===1 && result.protocolVersion===1) rpc(2,'session/new',{cwd,mcpServers:[]});
      if(j.id===2 && result.sessionId) {
        session=result.sessionId;
        rpc(3,'session/set_config_option',{sessionId:session,configId:'model',value:'["deepseek-official","deepseek-flash"]'});
      }
      if(j.id===3) rpc(4,'session/set_config_option',{sessionId:session,configId:'reasoning_effort',value:'off'});
      if(j.id===4) {
        const opts=result.configOptions||[];
        if (!opts.some(o=>o.id==='reasoning_effort'&&o.currentValue==='off') ||
            !opts.some(o=>o.id==='model'&&o.currentValue==='["deepseek-official","deepseek-flash"]')) return finish(false);
        rpc(5,'session/close',{sessionId:session});
      }
      if(j.id===5) finish(true);
    });
    rpc(1,'initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}});
  });
}
async function native(entry,args,cwd,env,signal){
  return new Promise((resolve,reject)=>{
    require('node:child_process').execFile(entry,args,{cwd,env,windowsHide:true,timeout:24000,signal,maxBuffer:256*1024},
      (e,out)=>e?reject(failed()):resolve(out));
  });
}
async function check(kind,entry,dir,signal) {
  signal.throwIfAborted();
  const base=path.resolve(dir,'clients');
  await fs.promises.mkdir(base,{recursive:true});
  const tmp=await fs.promises.mkdtemp(path.join(base,'.check-'));
  try {
    const env=childEnv(tmp,kind);
    env.PATH=[path.dirname(process.execPath),path.join(env.SystemRoot,'System32'),path.join(env.SystemRoot,'System32/WindowsPowerShell/v1.0')].join(';');
    if(kind==='codex'||kind==='kimi'){
      const text=await native(entry,['--version'],tmp,env,signal);
      const version=(kind==='codex'?/codex-cli (\d+\.\d+\.\d+)/:/^(\d+\.\d+\.\d+)/m).exec(text)?.[1];
      if(!version)throw failed();
      if(kind==='codex'){
        const help=await native(entry,['exec','--help'],tmp,env,signal);
        if(!['--json','--skip-git-repo-check','--ignore-user-config','--no-subagents','--ephemeral'].every(x=>help.includes(x)))throw failed();
      }else{
        const cli=await require('./kimi-cli').launch(entry,tmp,dir,null,signal);
        try{
          const r=await fetch(cli.origin+'/api/v1/models',{redirect:'error',headers:{authorization:'Bearer '+cli.token},
            signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
          if(!r.ok||!Array.isArray((await r.json())?.data?.items))throw failed();
        }finally{await cli.close();}
      }
      return version;
    }
    if (kind==='dsh') {
      env.DSH_PERMISSION_MODE='read-only';
      await run([entry,'--profile','acp','--patch',path.join(__dirname,'dsh-acp-patch.yml')],tmp,env,signal,true);
    } else if (kind==='mcode') {
      env.MINIMAX_DATA_DIR=path.join(tmp,'runtime');
      const help=await run([entry,'exec','--help'],tmp,env,signal);
      if(!['--permission','--effort','--model','--input','--session','--output-format','--no-ptc','--advisor','--max-steps'].every(flag=>help.includes(flag)))throw failed();
      let sqlite;
      try {
        sqlite=createRequire(entry).resolve('better-sqlite3');
        const dir=path.resolve(path.dirname(entry),'..','..');
        if(!sqlite.toLowerCase().startsWith(dir.toLowerCase()+path.sep))throw failed();
      } catch {throw failed();}
      const code="const db=new (require(process.argv[1]))(':memory:'); if(db.prepare('SELECT 1 as n').get().n!==1) process.exit(1); db.close()";
      await run(['-e',code,sqlite],tmp,env,signal);
    } else throw failed();
  } finally {
    if(path.dirname(tmp)===base && /^\.check-[a-zA-Z0-9]{6}$/.test(path.basename(tmp)))
      await fs.promises.rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:150}).catch(()=>{});
  }
}
module.exports={check};
