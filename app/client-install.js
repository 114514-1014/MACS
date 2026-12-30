'use strict';
// The renderer cannot supply a URL, package name, file path or command.
// This module does not receive an API key and never runs npm lifecycle scripts.
const fs=require('node:fs');
const fsp=fs.promises;
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const {setTimeout:delay}=require('node:timers/promises');
const {versions,gitBash}=require('./client-runtime');
const {execFile}=require('node:child_process');
const {createZstdDecompress}=require('node:zlib');

const registry='https://registry.npmjs.org/';
const maxBytes=220*1024*1024;
const fail=code=>Object.assign(new Error(code),{clientCode:code});
function plan(kind) {
  if (process.platform!=='win32'||process.arch!=='x64'||Number(process.versions.node.split('.')[0])!==24) throw fail('platform');
  if(kind==='codex')return {version:versions.codex,rows:[{
    dir:'codex',url:registry+'@openai/codex/-/codex-0.180.0-win32-x64.tgz',
    hash:'d2lvL89PG2IqUOoF66EeGOUP9swhXcXDrjcEUqf0oEwa6jUWbGGpi6pnZWugr4UsqsHNcPgMlA5JnHINRH6g0Q=='
  }]};
  if(kind==='kimi')return {version:versions.kimi,rows:[{
    dir:'kimi',native:true,format:'zstd',url:'https://cdn.kimi.com/kimi-code/binaries/2.11.1/kimi-code-win32-x64.zst',
    hash:'2cd7284242d1f3f1cb467ff721307c4c249a36ade339a503db80dd4a20abf244',
    binary:'e0965d584ff6acc707370f6298125e5e3ebf87e0a9092154477b7ed031ca3e7f'
  }]};
  if (kind!=='dsh' && kind!=='mcode') throw fail('unsupported');
  const lock=require('./client-tools/'+kind+'.json');
  if (lock.kind!==kind||lock.version!==versions[kind]) throw fail('manifest');
  if (process.platform!=='win32'||process.arch!=='x64'||Number(process.versions.node.split('.')[0])!==24||
      (lock.native && lock.native.abi!==process.versions.modules)) throw fail('platform');
  const rows=lock.deps.map(([dir,file,integrity])=>{
    if (!/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/?)+$/.test(dir) || dir.includes('..') ||
        !/^(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(file)||file.includes('..') ||
        !/^[A-Za-z0-9+/]{86}==$/.test(integrity)) throw fail('manifest');
    return {dir,url:registry+file,hash:integrity};
  });
  if (lock.native) {
    const {version,abi,digest}=lock.native;
    if (kind!=='mcode'||version!=='12.11.1'||!/^[0-9a-f]{64}$/.test(digest)) throw fail('manifest');
    rows.push({dir:'node_modules/better-sqlite3',native:true,hash:digest,
      alternate:'https://api.github.com/repos/WiseLibs/better-sqlite3/releases/assets/448381568',
      url:'https://github.com/WiseLibs/better-sqlite3/releases/download/v'+version+'/better-sqlite3-v'+version+'-node-v'+abi+'-win32-x64.tar.gz'});
  }
  return {version:lock.version,rows};
}
async function receive(task,file,signal,onBytes) {
  const hash=createHash(task.native?'sha256':'sha512');
  let url=task.url;
  const timeout=AbortSignal.any([signal,AbortSignal.timeout(900000)]);
  const options={redirect:'manual',signal:timeout,headers:{accept:'application/octet-stream','user-agent':'MACS-ClientSetup/1'}};
  let response=await fetch(url,options);
  if (task.native && !task.format && [301,302,303,307,308].includes(response.status)) {
    const next=new URL(response.headers.get('location')||'',url);
    await response.body?.cancel();
    if (next.protocol!=='https:' || next.username || next.password ||
        !['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(next.host)) throw fail('source');
    response=await fetch(next,options);
  }
  if (response.status!==200 || !response.body) {await response.body?.cancel();throw fail('network');}
  if (Number(response.headers.get('content-length'))>maxBytes) {await response.body.cancel();throw fail('size');}
  let size=0;
  await pipeline(response.body,async function*(chunks) {
    for await(const chunk of chunks) {
      size+=chunk.length;
      if (size>maxBytes) throw fail('size');
      hash.update(chunk);onBytes(chunk.length);yield chunk;
    }
  },fs.createWriteStream(file,{flags:'wx'}),{signal:timeout});
  if (hash.digest(task.native?'hex':'base64')!==task.hash) throw fail('integrity');
}
async function download(task,file,signal,onBytes) {
  for (let attempt=0;attempt<3;attempt++) {
    signal.throwIfAborted();
    try {return await receive(task.alternate && attempt===1?{...task,url:task.alternate}:task,file,signal,onBytes);}
    catch (e) {
      await fsp.rm(file,{force:true});
      signal.throwIfAborted();
      if (e.code==='ENOSPC') throw fail('space');
      if (['EPERM','EACCES'].includes(e.code)) throw fail('storage');
      if ((e.clientCode && e.clientCode!=='network') || attempt===2) throw e.clientCode?e:fail('network');
      await delay(700*(attempt+1),undefined,{signal});
    }
  }
}
async function cached(task,cache,folder,signal,onBytes) {
  const digest=task.native?task.hash:Buffer.from(task.hash,'base64').toString('hex');
  const name=digest+'.tgz',file=path.join(cache,name);
  let found;
  try {found=await fsp.lstat(file);} catch(e) {if(e.code!=='ENOENT')throw e;}
  if (found) {
    if (!found.isFile()) throw fail('storage');
    if (found.size<=maxBytes) {
      const hash=createHash(task.native?'sha256':'sha512');
      for await(const chunk of fs.createReadStream(file,{signal})) hash.update(chunk);
      if(hash.digest('hex')===digest) return file;
    }
    await fsp.unlink(file);
  }
  const incoming=path.join(folder,name);
  await download(task,incoming,signal,onBytes);
  await fsp.rename(incoming,file);
  return file;
}
// Only the fixed npm package prefix or the single pinned Windows SQLite binary.
async function unpack(task,file,stage) {
  const tar=require('./client-tools/tar-8.2.3.cjs');
  const dest=path.resolve(stage,task.dir);
  if (!dest.startsWith(stage+path.sep)) throw fail('manifest');
  await fsp.mkdir(dest,{recursive:true});
  if(task.format==='zstd'){
    const hash=createHash('sha256');let size=0;
    await pipeline(fs.createReadStream(file),createZstdDecompress(),async function*(chunks){
      for await(const chunk of chunks){
        if((size+=chunk.length)>512*1024*1024)throw fail('size');
        hash.update(chunk);yield chunk;
      }
    },fs.createWriteStream(path.join(dest,'kimi.exe'),{flags:'wx'}));
    if(hash.digest('hex')!==task.binary)throw fail('integrity');
    return;
  }
  let bad=false,prefix;
  try {
    await tar.x({file,cwd:dest,strip:task.native?0:1,strict:true,noChmod:true,noMtime:true,
      filter:(name,entry)=>{
        if (task.native && name!=='build/Release/better_sqlite3.node') return false;
        const root=name.split('/')[0];
        prefix??=root;
        if (!['File','Directory','OldFile'].includes(entry.type) || root!==prefix ||
            /[\\:\0]|(?:^|\/)\.\.(?:$|\/)/.test(name) || !name.includes('/') ||
            (!task.native && root!=='package' && root!==path.posix.basename(task.dir))) {bad=true;return false;}
        name=path.posix.normalize(name);
        if(!task.native) name='package/'+name.slice(root.length+1);
        if (!task.native && (/^package\/node_modules\//.test(name) ||
          /^package\/embedded\/(?:computer-use\/[^/]+|mcode-tools\/native)\/(?:darwin-[^/]+|win32-arm64)\//.test(name))) return false;
        return true;
      }});
    if (bad) throw fail('archive');
    await fsp.access(path.join(dest,task.native?'build/Release/better_sqlite3.node':'package.json'));
  } catch(e) {
    if (e.code==='ENOSPC') throw fail('space');
    if (['EPERM','EACCES'].includes(e.code)) throw fail('storage');
    if(process.env.MACS_INSTALL_DIAGNOSTICS==='1') console.error('unpack',task.dir,e.code||e.message);
    throw fail('archive');
  }
}
function removeStage(parent,dir) {
  if (path.dirname(dir)!==parent || !/^\.staging-[a-zA-Z0-9]{6}$/.test(path.basename(dir))) throw fail('storage');
  return fsp.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});
}
async function install(dir,kind,verify,progress,signal) {
  const {rows,version}=plan(kind);
  const base=path.resolve(dir,'clients',kind);
  const cache=path.join(base,'.cache');
  await fsp.mkdir(cache,{recursive:true});
  const files=new Map();
  const folder=await fsp.mkdtemp(path.join(base,'.staging-'));
  const pending=path.join(folder,'package');
  const controller=new AbortController();
  const stop=AbortSignal.any([signal,controller.signal]);
  const status={phase:'download',done:0,total:rows.length,bytes:0};
  let last=0;
  const publish=(bytes=0,force=false)=>{
    status.bytes+=bytes;
    if(force || Date.now()-last>=200){progress({...status});last=Date.now();}
  };
  let i=0,firstError;
  async function work() {
    while (!stop.aborted) {
      const index=i++;
      if(index>=rows.length) return;
      const task=rows[index];
      try {
        if (!files.has(task.hash)) files.set(task.hash,cached(task,cache,folder,stop,publish));
        const file=await files.get(task.hash);
        stop.throwIfAborted();
        await unpack(task,file,pending);
        ++status.done;publish();
      } catch (error) {
        if (!firstError) {
          firstError=error;controller.abort();
          if(process.env.MACS_INSTALL_DIAGNOSTICS==='1') console.error(kind,task.dir,error.clientCode||error.code);
        }
        return;
      }
    }
  }
  try {
    publish(0,true);
    await Promise.all(Array.from({length:6},work));
    signal.throwIfAborted();
    if (firstError) throw firstError;
    status.phase='check';publish(0,true);
    await verify(kind,pending,signal);
    signal.throwIfAborted();
    const id='v'+version+'-'+randomUUID();
    const next=path.join(folder,'current.json');
    await fsp.writeFile(next,JSON.stringify({id}),{flag:'wx'});
    signal.throwIfAborted();
    const target=path.join(base,id);
    await fsp.rename(pending,target);
    try {
      signal.throwIfAborted();
      await fsp.rename(next,path.join(base,'current.json'));
    } catch (e) {
      await fsp.rename(target,pending).catch(()=>{});
      throw e;
    }
    status.phase='done';publish(0,true);
    for(const promise of files.values()) await fsp.unlink(await promise).catch(()=>{});
  } finally {
    await removeStage(base,folder).catch(()=>{});
  }
}
// MinGit's sh.exe is GNU Bash. Keep the complete verified distribution with
// its notices, using a bash.exe name to select Bash mode. No PATH/registry edits.
const gitPackage={native:true,hash:'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28',
  url:'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip',
  alternate:'https://api.github.com/repos/git-for-windows/git/releases/assets/813861615'};
async function ensureShell(dir,progress,signal){
  if(gitBash(dir))return;
  const base=path.resolve(dir,'clients','kimi');
  const cache=path.join(base,'.cache');
  await fsp.mkdir(cache,{recursive:true});
  const folder=await fsp.mkdtemp(path.join(base,'.staging-'));
  let bytes=0;
  try{
    const update=n=>progress({phase:'dependency',bytes:bytes+=n,total:1,done:0});
    update(0);
    const file=await cached(gitPackage,cache,folder,signal,update);
    const dest=path.join(folder,'git'),bin=path.join(dest,'usr/bin');
    await fsp.mkdir(dest);
    const exe=path.join(process.env.SystemRoot,'System32/tar.exe');
    await new Promise((resolve,reject)=>execFile(exe,['-xf',file,'-C',dest],{windowsHide:true,timeout:120000,signal},
      e=>e?reject(fail('dependency')):resolve()));
    await fsp.copyFile(path.join(bin,'sh.exe'),path.join(bin,'bash.exe'),fs.constants.COPYFILE_EXCL);
    signal.throwIfAborted();
    if(!gitBash(dir))await fsp.rename(dest,path.join(base,'git-2.56.1.2'));
    await fsp.unlink(file).catch(()=>{});
    if(!gitBash(dir))throw fail('dependency');
  }finally{await removeStage(base,folder).catch(()=>{});}
}
module.exports={plan,install,download,unpack,ensureShell,gitPackage};
