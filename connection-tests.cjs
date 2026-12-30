'use strict';
// All files belong to this isolated scratch directory. The fake client entries
// below are only read as metadata. None of them is executed or downloaded.
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');
const app=path.resolve(process.argv[2]||__dirname,'app');
const {connectionStore,profile,official}=require(path.join(app,'connection-profile'));
const {ids,versions,entries,locate}=require(path.join(app,'client-runtime'));
const {bindings,options}=require(path.join(app,'managed-agents'));
const {createService}=require(path.join(app,'client-service'));
const config=JSON.parse(fs.readFileSync(path.join(app,'config.json'),'utf8'));
const temp=fs.mkdtempSync(path.join(__dirname,'offline-binds-'));
const file=(name,data)=>{
  fs.mkdirSync(path.dirname(name),{recursive:true});
  fs.writeFileSync(name,data,{flag:'wx'});
};
function fakeClient(kind) {
  const root=path.join(temp,'clients',kind);
  const id='v'+versions[kind]+'-'+randomUUID();
  const entry=path.join(root,id,entries[kind]);
  file(path.join(root,'current.json'),JSON.stringify({id}));
  file(entry,'offline metadata fixture');
  if(kind==='dsh'||kind==='mcode'){
    const name=kind==='dsh'?'@deepseek-ai/dsh':'@minimax-ai/code';
    file(path.join(root,id,'node_modules',name,'package.json'),JSON.stringify({name,version:versions[kind]}));
  }
  if(kind==='kimi')file(path.join(root,'git-2.56.1.2/usr/bin/bash.exe'),'metadata only');
  return locate(temp,kind,'managed');
}
async function run(){
  for(const k of ['LOCALAPPDATA','APPDATA','USERPROFILE','ProgramFiles','ProgramFiles(x86)'])process.env[k]=temp;
  file(path.join(temp,'client-setup.json'),'{"completed":true}');
  const svc=()=>createService(temp,config,true);
  const previous=svc();
  assert(previous.read().firstRun);
  assert.deepEqual(previous.read().providers.map(p=>p.kind),Object.keys(ids));
  assert(previous.read().providers.every(p=>!p.linked&&p.issue==='setup'));
  await previous.perform({action:'finish'});
  assert(!svc().read().firstRun);
  await assert.rejects(previous.perform({action:'save',kind:'codex',job:'unknown',version:'default',mode:'official'}),e=>e.setupCode==='recheck');
  await assert.rejects(previous.perform({action:'prepare',kind:'codex',source:'download',key:'fixture-only'}),e=>e.setupCode==='request');
  const input={mode:'custom',endpoint:'https://models.example.com/v1',models:['sample/lite']};
  for(const [kind,id] of Object.entries(ids)){
    const client=fakeClient(kind);assert(client&&client.entry);
    const member={kind,id};
    const store=connectionStore(temp,kind),key=randomUUID();
    assert(!store.status().linked);
    const protocol=official[kind].protocols[0];
    const custom={...input,protocol};
    for(const wire of official[kind].protocols) {
      assert.equal(profile(kind,{...custom,protocol:wire}).protocol,wire);
    }
    assert.throws(()=>profile(kind,{...custom,protocol:'unknown'}),e=>e.setupCode==='protocol');
    assert.throws(()=>profile(kind,{...custom,endpoint:'https://models.example.com/v1/responses'}),e=>e.setupCode==='base');
    assert.throws(()=>profile(kind,{...custom,models:[]}),e=>e.setupCode==='models');
    store.save({version:'default',mode:'official',key},client);
    const live=connectionStore(temp,kind).active();
    assert.equal(live.endpoint,official[kind].endpoint);assert.equal(live.key,key);
    const settings=bindings(temp).setting(member);
    assert(!JSON.stringify(svc().read()).includes(key));
    assert(!fs.readFileSync(path.join(temp,'connection-'+kind+'.dpapi'),'utf8').includes(key));
    assert.throws(()=>store.save({...custom,version:live.version,reuse:true},client),e=>e.setupCode==='key');
    store.save({...custom,version:live.version,key},client);
    const next=connectionStore(temp,kind).active();
    assert.notEqual(next.version,live.version);
    assert.equal(next.key,key);assert.equal(next.protocol,protocol);
    assert.notEqual(bindings(temp).setting(member),settings);
    assert.equal(options(member,store.status(),[])[0].label,input.models[0]);
    assert.throws(()=>store.save({action:'reset',version:live.version}),e=>e.setupCode==='conflict');
    store.save({...custom,version:next.version,reuse:true},client);
    const current=store.status();
    assert(!current.issue&&current.linked);
    assert.equal(store.active().key,key);
    fs.appendFileSync(client.entry,' changed');
    assert.equal(store.status().issue,'changed');
    assert.throws(()=>store.active(),e=>e.setupCode==='recheck');
    await svc().perform({action:'reset',kind,version:current.version});
    assert(!store.status().linked);
    assert(fs.existsSync(client.entry));
    assert(!fs.existsSync(path.join(temp,'connection-'+kind+'.dpapi')));
    console.log('PASS',kind,'official/custom, DPAPI, reload, client change and disconnect');
  }
  assert(svc().read().providers.every(p=>!p.linked));
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  const actual=fs.realpathSync.native(temp);
  if(path.dirname(actual)===fs.realpathSync.native(__dirname)&&/^offline-binds-[A-Za-z0-9]{6}$/.test(path.basename(actual)))
    fs.rmSync(actual,{recursive:true,force:true});
});
