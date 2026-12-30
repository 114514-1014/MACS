'use strict';
// Test the staged backend with empty, disposable profile folders. No live
// account, vendor installation, desktop UI, or generated message is needed.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const base=path.resolve(process.argv[2] || __dirname);
const app=path.join(base,'app');
const config=JSON.parse(fs.readFileSync(path.join(app,'config.json'),'utf8'));
assert.equal(config.clientMode,'on-demand');
assert.deepEqual(config.members.map(m=>m.kind),['codex','dsh','mcode','kimi']);
const temp=fs.mkdtempSync(path.join(__dirname,'offline-profile-'));
const data=path.join(temp,'data');
async function launch(first) {
  const server=net.createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));
  const url='http://127.0.0.1:'+port;
  const env={HOME:temp,USERPROFILE:temp,LOCALAPPDATA:temp,APPDATA:temp,ProgramFiles:temp,
    MACS_DATA_DIR:data,PORT:String(port),TEMP:temp,TMP:temp};
  for(const k of ['SystemRoot','WINDIR','SystemDrive','ComSpec','OS','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE']){
    if(process.env[k])env[k]=process.env[k];
  }
  const child=spawn(process.execPath,[path.join(app,'server.js')],{cwd:app,windowsHide:true,env,stdio:['ignore','pipe','pipe']});
  const end=once(child,'close');
  child.stderr.on('data',data=>process.stderr.write(data));
  try{
    const timer=AbortSignal.timeout(20000);
    let out='';
    while(!out.includes('群聊已启动：'+url)) {
      const r=await Promise.race([once(child.stdout,'data',{signal:timer}),end]);
      if(!Buffer.isBuffer(r[0]))throw Error('Backend stopped before startup');
      out+=r[0].toString();
    }
    async function request(name,body){
      const response=await fetch(url+name,{redirect:'error',signal:AbortSignal.timeout(8000),
        headers:{origin:url,'X-MACS-Tools':'1','X-MACS-Settings':'1','Content-Type':'application/json'},
        ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
      assert.equal(response.status,200,name);
      return response;
    }
    const providers=async()=> (await request('/api/clients')).json();
    const status=await providers();
    assert.equal(status.firstRun,first);
    assert.equal(status.onDemand,true);
    assert.deepEqual(status.providers.map(p=>p.kind),config.members.map(m=>m.kind));
    for(const p of status.providers){
      assert.equal(p.linked,false);
      assert.equal(p.mode,'none');
      assert.equal(p.issue,'setup');
      assert.equal(p.version,'default');
      assert(p.release && p.official && p.official.endpoint.startsWith('https://'));
      assert(p.options.every(o=>o.source!=='managed'));
    }
    const page=await (await request('/')).text();
    assert.match(page,/clients\.js/);
    for(const icon of ['gpt.png','dsh.png','minimax.png','kimi.png']){
      const image=await request('/avatars/'+icon);
      assert.match(image.headers.get('content-type'),/^image\//);
      const png=Buffer.from(await image.arrayBuffer());
      assert.equal(png.toString('hex',0,8),'89504e470d0a1a0a');
      const edge=png.readUInt32BE(16);
      assert.equal(edge,png.readUInt32BE(20));
      assert(edge >= (icon==='minimax.png'?512:128),icon+' image is too small');
    }
    const chat=async route=>(await request(route)).json();
    const {chats}=await chat('/api/chats');
    assert.equal(chats.length,1);
    const suffix='?chat='+chats[0].id;
    const state=await chat('/api/state'+suffix);
    assert.deepEqual(state.memberCatalog.map(m=>m.kind),config.members.map(m=>m.kind));
    assert(state.memberCatalog.every(m=>!!m.connection?.issue));
    assert.deepEqual(state.members,[]);
    assert.equal(state.needsRoster,first);assert.equal(state.needsConnection,first);
    assert.equal((await chat('/api/settings'+suffix)).members.length,0);
    const profile=await chat('/api/personal');
    assert.equal(profile.hasDefault,false);
    assert.equal(profile.profile.name,first?'':'Example');
    const balances=await chat('/api/balance');
    assert.equal(balances.providers.length,4);
    assert(balances.providers.every(p=>p.unconfigured));
    if(first){
      const user={...profile.profile,name:'Example'};
      assert.equal((await (await request('/api/personal',user)).json()).profile.version,1);
      const body={title:'Local',allowWrite:false,members:[],openscad:{enabled:true,facets:48,policy:'ask'}};
      await request('/api/chats/setup'+suffix,body);
      const ready=await chat('/api/state'+suffix);
      assert(!ready.needsRoster && ready.tools.openscad.enabled && !ready.members.length);
      assert(!JSON.stringify(ready).includes('Example'));

      await request('/api/clients',{action:'finish'});
      assert.equal((await providers()).firstRun,false);
    }
    assert(!fs.existsSync(path.join(data,'clients')));
    assert(!fs.readdirSync(data).some(s=>s.endsWith('.dpapi')));
    console.log('PASS',first?'first launch and skip':'restart after skip','four services, no clients, no credentials');
  }finally{
    if(child.exitCode===null)child.kill();
    await end;
  }
}
(async()=>{
  try{await launch(true);await launch(false);}
  finally{
    const actual=fs.realpathSync.native(temp);
    if(path.dirname(actual)===fs.realpathSync.native(__dirname)&&/^offline-profile-[A-Za-z0-9]{6}$/.test(path.basename(actual))){
      fs.rmSync(actual,{recursive:true,force:true,maxRetries:4});
    }
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
