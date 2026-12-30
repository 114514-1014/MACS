'use strict';
// Local-only OpenSCAD adapter. Never resolve a command, path or argument from a model response.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const policies = ['ask','allow','deny'];
const defaults = () => ({enabled:false, policy:'ask', facets:48});
function settings(raw) {
  if (!raw || typeof raw.enabled !== 'boolean' || !policies.includes(raw.policy)
      || ![24,48,96].includes(raw.facets)) return null;
  return {enabled:raw.enabled, policy:raw.policy, facets:raw.facets};
}

function findProgram() {
  const win = process.platform === 'win32';
  const exe = win ? 'openscad.exe' : 'openscad';
  const override = process.env.MACS_OPENSCAD;
  const candidates = [];
  if (override) {
    if (path.isAbsolute(override) && path.basename(override).toLowerCase() === exe)
      candidates.push(override);
  } else if (win) {
    const desktop = path.join(os.homedir(),'Desktop');
    const parents = [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Programs'),desktop];
    for (const parent of parents.filter(Boolean)) {
      const root = path.join(parent,'OpenSCAD');
      candidates.push(path.join(root,exe));
      try {
        const versions = fs.readdirSync(root,{withFileTypes:true})
          .filter(e=>e.isDirectory() && /^openscad-\d[\d.-]*$/i.test(e.name)).map(e=>e.name).sort().reverse();
        for (const v of versions) candidates.push(path.join(root,v,exe));
      } catch {}
    }
  } else {
    candidates.push('/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD','/usr/bin/openscad','/usr/local/bin/openscad','/opt/homebrew/bin/openscad');
  }
  for (const file of candidates) {
    try {
      const real = fs.realpathSync(file), st = fs.statSync(real);
      if (!st.isFile() || path.basename(real).toLowerCase() !== exe || (win && real.startsWith('\\\\'))) continue;
      return { file:real, stamp:[real,st.size,st.mtimeMs,st.ino].join('|') };
    } catch {}
  }
  return null;
}

function validateSource(source) {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 48000 || source.includes('\0'))
    throw Error('请提供不超过 48 KB 的 OpenSCAD 源码。');
  // Only self-contained geometry. Strings and comments are not executable identifiers.
  const code=source.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"/g, ' ');
  if (/\b(?:include|use|import(?:_\w+)?|surface|dxf_dim|dxf_cross|text|echo)\b/i.test(code)
      || /\$(?:preview|vpt|vpr|vpd|vpf)\s*=/i.test(code))
    throw Error('只支持独立几何模型，请移除外部引用、文件读取、文字与调试输出。');
  for (const m of code.matchAll(/\$fn\s*=(?!=)\s*([^;,)]+)/g)) {
    if (!/^\d{1,3}$/.test(m[1].trim()) || +m[1] > 128)
      throw Error('请将 $fn 设为不超过 128 的整数。');
  }
  return source.trim() + '\n';
}
function prepare(source,facets) {
  const valid=validateSource(source);
  if(![24,48,96].includes(facets)) throw Error('请检查曲面精度。');
  if (/\$fn\s*=(?!=)/.test(valid.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,' '))) return valid;
  return validateSource('$fn = '+facets+';\n'+valid);
}
function extract(text) {
  const raw=String(text || '');
  const requests=[...raw.matchAll(/^[ \t]*```macs-openscad[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gmi)];
  if (!requests.length && !/^\s*\x60\x60\x60macs-openscad/im.test(raw)) return null;
  if (requests.length!==1) throw Error('一次只能提交一个 OpenSCAD 模型。');
  const summary=raw.replace(requests[0][0],'').trim().replace(/[\r\n]+/g,' ').slice(0,140);
  return {source:validateSource(requests[0][1]), summary};
}
function label(raw) {
  const s=String(raw || '').trim().replace(/[^\p{L}\p{N}_ -]+/gu,'').slice(0,42).trim();
  if (!s || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) return 'OpenSCAD';
  return s;
}
function checkMesh(buf) {
  if (buf.length<134 || buf.length>20000084) throw Error('没有生成有效的三维模型，或模型超过 40 万个三角面。');
  const n=buf.readUInt32LE(80);
  if (n<4 || 84+n*50!==buf.length) throw Error('STL 文件不完整，请检查模型。');
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  for(let i=0;i<n;i++) {
    for(let j=0;j<9;j++) {
      const v=buf.readFloatLE(96+i*50+j*4),a=j%3;
      if (!Number.isFinite(v) || Math.abs(v)>1e7) throw Error('模型坐标无效。');
      if(v<min[a]) min[a]=v;
      if(v>max[a]) max[a]=v;
    }
  }
  const dims=max.map((v,i)=>+(v-min[i]).toFixed(3));
  if (dims.some(v=>v<=0)) throw Error('模型缺少厚度，请生成三维实体。');
  return {triangles:n,dims};
}

// CLI writes the triangle count by seeking back to the beginning of the file. Pipes cannot do that.
async function render(program,source,facets,signal) {
  if(signal.aborted) throw Error('建模已取消。');
  if (!program || findProgram()?.stamp!==program.stamp) throw Error('OpenSCAD 程序已变动，请重新检测。');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'macs-scad-'));
  const src=path.join(tmp,'model.scad'), mesh=path.join(tmp,'model.stl');
  try {
    fs.writeFileSync(src,prepare(source,facets),{flag:'wx'});
    const env={};
    for(const k of ['SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','APPDATA','HOME','TMP','TEMP','LANG','SystemDrive'])
      if(process.env[k]) env[k]=process.env[k];
    if(process.platform==='win32') env.PATH=[path.dirname(program.file),path.join(env.SystemRoot||'C:\\Windows','System32')].join(';');
    await new Promise((resolve,reject)=>{
      const child=spawn(program.file,['--export-format','binstl','-o',mesh,src],
        {shell:false,cwd:tmp,env,windowsHide:true,stdio:['ignore','ignore','pipe']});
      let note='',timedOut=false;
      child.stderr.setEncoding('utf8');
      child.stderr.on('data',d=>{ if(note.length<12000) note+=d; });
      const stop=()=>{try{child.kill('SIGKILL');}catch{}};
      const timer=setTimeout(()=>{timedOut=true;stop();},60000);
      const done=(err,code)=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',stop);
        if(signal.aborted) return reject(Error('建模已取消。'));
        if(timedOut) return reject(Error('建模超过 60 秒，已停止。请简化几何或降低分段。'));
        if (err) return reject(Error('OpenSCAD 启动失败，请检查本机程序。'));
        const issue=note.split(/\r?\n/).find(l=>/ERROR:|WARNING:|Simple:\s*no/i.test(l));
        if(code!==0 || issue || !fs.existsSync(mesh)) {
          const detail=(issue||'').replaceAll(tmp,'').replace(/[\x00-\x1f]/g,' ').slice(0,180);
          return reject(Error('OpenSCAD 无法生成有效实体。'+detail));
        }
        resolve();
      };
      signal.addEventListener('abort',stop,{once:true});
      let failure=null;
      child.on('error',e=>{failure=e;});
      child.once('close',code=>done(failure,code));
    });
    if(fs.statSync(mesh).size>20000084) throw Error('模型超过 40 万个三角面，请简化模型。');
    const data=fs.readFileSync(mesh);
    return {data,...checkMesh(data)};
  } finally {
    for (const f of [src,mesh]) {try{fs.unlinkSync(f);}catch{}}
    try{fs.rmdirSync(tmp);}catch{}
  }
}
module.exports={settings,defaults,findProgram,validateSource,prepare,extract,render,label,checkMesh};
