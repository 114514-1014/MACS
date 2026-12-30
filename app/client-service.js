'use strict';
// Setup verifies the vendor program before the browser submits a key. Jobs hold
// only program identities and progress, never credentials or a user-supplied path.
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {entries,versions,locate,choices,ids,gitBash}=require('./client-runtime');
const {check}=require('./client-check');
const {install,ensureShell}=require('./client-install');
const {connectionStore,official,discover,fail}=require('./connection-profile');
const running=job=>job && ['download','dependency','check','cancelling'].includes(job.phase);
function createService(dir,config,strict,changed) {
  const marker=path.resolve(dir,'client-setup-v2.json');
  const enabled=Object.keys(ids).filter(k=>config.members.some(m=>m.enabled!==false&&m.kind===k));
  const stores=Object.fromEntries(enabled.map(k=>[k,connectionStore(dir,k,strict)]));
  const jobs=new Map(),listing=new Set();
  const first=()=>strict&&enabled.length>0&&!fs.existsSync(marker);
  function getJob(kind) {
    const j=jobs.get(kind);
    if (j && !running(j) && j.expires<Date.now()) {jobs.delete(kind);return;}
    return j;
  }
  function read() {
    return {onDemand:strict,firstRun:first(),providers:enabled.map(kind=>{
      const job=getJob(kind);
      const progress=job && {id:job.id,source:job.source,phase:job.phase,done:job.done,total:job.total,bytes:job.bytes,error:job.error};
      return {kind,id:ids[kind],release:versions[kind],options:choices(dir,kind),official:official[kind],
        needsShell:kind==='kimi'&&!gitBash(dir),...stores[kind].status(),job:progress};
    })};
  }
  function start(kind,source,allowShell) {
    if (running(getJob(kind))) throw fail('busy',409);
    const candidate=source!=='download'?locate(dir,kind,source):null;
    if (source!=='download' && !candidate) throw fail('missing');
    if(kind==='kimi'&&!gitBash(dir)&&source!=='download'&&!allowShell)throw fail('dependency');
    const controller=new AbortController(), signal=controller.signal;
    const job={id:randomUUID(),source,controller,phase:candidate?'check':'download',done:0,total:0,bytes:0};
    jobs.set(kind,job);
    (async()=>{
      try {
        const binding=candidate?.source||'managed';
        if (kind==='kimi'&&!gitBash(dir)){
          await ensureShell(dir,update=>{if(!signal.aborted)Object.assign(job,update);},signal);
          signal.throwIfAborted();
          job.phase=candidate?'check':'download';job.bytes=job.done=job.total=0;
        }
        if (candidate) await check(kind,candidate.entry,dir,signal);
        else await install(dir,kind,(k,stage,s)=>check(k,path.join(stage,entries[k]),dir,s),update=>{
          if (!signal.aborted && update.phase!=='done') Object.assign(job,update);
        },signal);
        signal.throwIfAborted();
        const current=locate(dir,kind,binding);
        if (!current || (candidate && (candidate.entry!==current.entry || candidate.version!==current.version || candidate.stamp!==current.stamp))) throw fail('changed');
        job.checked=current;
        job.phase='ready';
      } catch (e) {
        job.phase=signal.aborted?'cancelled':'failed';
        if (!signal.aborted) job.error=e.setupCode||e.clientCode||
          (e.code==='ENOSPC'?'space':['EACCES','EPERM','EBUSY','ENOENT'].includes(e.code)?'storage':'check');
      } finally {
        job.expires=Date.now()+15*60*1000;
        delete job.controller;
      }
    })();
  }
  async function perform(data) {
    if(!data || typeof data!=='object'||Array.isArray(data)) throw fail('request');
    const {action,kind,source,id}=data;
    const fields={
      finish:['action'],prepare:['action','kind','source','allowShell'],cancel:['action','kind','id'],
      models:['action','kind','mode','endpoint','protocol','key','reuse','version'],
      save:['action','kind','mode','endpoint','protocol','models','key','reuse','version','job'],
      reset:['action','kind','version']
    };
    if(!Object.hasOwn(fields,action)||Object.keys(data).some(key=>!fields[action].includes(key)))throw fail('request');
    if(action==='finish'){
      if(first()){
        fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(marker,JSON.stringify({completed:true}),{flag:'wx'});
      }
    }else if(!enabled.includes(kind))throw fail('unsupported');
    else if(action==='prepare' && typeof source==='string')start(kind,source,data.allowShell===true);
    else if(action==='cancel'){
      const job=getJob(kind);
      if (!job || job.id!==id)throw fail('conflict',409);
      if(running(job)){job.phase='cancelling';job.controller.abort();}
      else jobs.delete(kind);
    }else if(action==='models'){
      if(listing.has(kind))throw fail('busy',409);
      listing.add(kind);
      try{return {models:await discover(kind,data,stores[kind])};}
      finally{listing.delete(kind);}
    }else if(action==='save'||action==='reset'){
      const job=getJob(kind);
      if (running(job))throw fail('busy',409);
      if(action==='save'){
        if (!job||job.id!==data.job||job.phase!=='ready')throw fail('recheck',409);
        const found=locate(dir,kind,job.checked.source);
        if(!found||found.entry!==job.checked.entry||found.stamp!==job.checked.stamp||found.version!==job.checked.version)throw fail('changed',409);
        stores[kind].save(data,found);
      }else stores[kind].save(data);
      jobs.delete(kind);
      changed?.(ids[kind]);
    }else throw fail('request');
    return read();
  }
  function cancelAll() {for(const job of jobs.values()) job.controller?.abort();}
  return {read,perform,stores,cancelAll};
}
module.exports={createService};
