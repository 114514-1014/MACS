'use strict';
// Runs against an unpacked stage. All sample files and messages are synthetic.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const stage=path.resolve(process.argv[2] || __dirname);
const app=path.join(stage,'app'), A=require(path.join(app,'attachments.js'));
const html=fs.readFileSync(path.join(app,'public','index.html'),'utf8');
for(const name of ['attachments.js','attachments.css']) {
  assert(html.includes('/'+name));assert(fs.statSync(path.join(app,'public',name)).size>0);
}
assert(html.includes('id="attachmentPicker"')&&html.includes('id="attachBtn"'));
const png=fs.readFileSync(path.join(app,'public','avatars','app-icon.png'));
const rows=[['图.png',png],['尺寸.csv',Buffer.from('件数,4\n/stop')],['尺寸.csv',Buffer.from('宽,23')]];
function message(entries,text='@DSH 核对尺寸'){
  const data=Buffer.from(JSON.stringify({text,files:entries.map(([name,b])=>({name,size:b.length}))}));
  const head=Buffer.alloc(4);head.writeUInt32BE(data.length);
  return Buffer.concat([head,data,...entries.map(a=>a[1])]);
}
function request(bytes=message(rows)) {
  const r=Readable.from([bytes.subarray(0,4),bytes.subarray(4)]);
  r.method='POST';
  r.headers={origin:'http://127.0.0.1:18787',host:'127.0.0.1:18787','sec-fetch-site':'same-origin',
    'x-macs-files':'1','content-type':'application/octet-stream','content-length':String(bytes.length)};
  return r;
}
(async()=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'macs-attachments-'));
  try {
    const req=request();assert(A.allowed(req,18787));
    const wrong=request();wrong.headers.origin='http://localhost:7777';assert(!A.allowed(wrong,18787));
    const pkt=await A.receive(req);assert.equal(pkt.text,'@DSH 核对尺寸');
    for (const bad of [message([]),message(Array(11).fill(rows[0])),message([['../img.png',png]]),message(rows).subarray(0,-1)])
      await assert.rejects(A.receive(request(bad)));
    assert.equal(fs.readdirSync(base).length,0);
    console.log('PASS attachments: UI assets, request origin, limits, names and packet boundaries');
    const member={id:'DSH'},ctx={members:[member],known:[member],names:()=>['dsh'],byId:s=>s==='DSH'?member:null};
    assert.equal(A.preflight(pkt.text,ctx),'');assert.equal(A.preflight('/ask DSH',ctx),'');
    for(const t of ['/stop','@Missing','/ask Unknown test','/mode write'])assert(A.preflight(t,ctx));
    assert(A.preflight('',{...ctx,busy:true}));
    assert.throws(()=>A.commit(base,pkt.files,()=>{throw Error('simulated storage failure');}));
    assert.deepEqual(fs.readdirSync(path.join(base,'attachments')),[]);
    console.log('PASS attachments: routing and rollback');
    const msg=A.commit(base,pkt.files,attachments=>({from:'user',id:1,attachments}));
    const items=A.sources(base,[msg],1);assert.equal(items.length,rows.length);
    assert.equal(new Set(items.map(f=>f.file)).size,rows.length);
    items.forEach((f,i)=>assert.deepEqual(fs.readFileSync(f.file),rows[i][1]));
    assert(!JSON.stringify(msg).includes(base));assert.equal(A.sources(base,[],1).length,0);
    assert.equal(A.dshBlocks('test',items,true)[1].data,png.toString('base64'));
    assert.equal(A.dshBlocks('test',items,false).length,1);
    assert.equal(A.nativeFiles(items,'codex').length,1);assert.equal(A.nativeFiles(items,'mcode').length,3);
    assert.match(A.describe(items),/件数,4/);
    const blind=A.describe(items,true);
    assert(!blind.includes('尺寸.csv'));assert(!blind.includes('attachments'));assert.match(blind,/宽,23/);
    console.log('PASS attachments: content, isolated files, adapter formats and anonymous excerpts');
  } finally {
    // Remove only the temporary directory returned above for this test.
    fs.rmSync(base,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
