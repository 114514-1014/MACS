'use strict';
const fs=require('node:fs');
const path=require('node:path');
const versions=Object.freeze({codex:'0.180.0',dsh:'0.2.1-rc.2',mcode:'0.8.4',kimi:'2.11.1'});
const codexBin='vendor/x86_64-pc-windows-msvc/bin/codex.exe';
const entries=Object.freeze({codex:'codex/'+codexBin,dsh:'node_modules/@deepseek-ai/dsh/lib/bin.js',mcode:'node_modules/@minimax-ai/code/cli.js',kimi:'kimi/kimi.exe'});
const programs={dsh:'@deepseek-ai/dsh',mcode:'@minimax-ai/code'};
const ids=Object.freeze({codex:'GPT',dsh:'DSH',mcode:'MiniMax',kimi:'Kimi'});
const labels=Object.freeze({codex:'ChatGPT',dsh:'DeepSeek',mcode:'MiniMax',kimi:'Kimi'});
const fileOk=f=>{try{return fs.statSync(f).isFile();}catch{return false;}};
function gitBash(dir) {
  const candidates=[path.resolve(dir,'clients','kimi','git-2.56.1.2','usr/bin/bash.exe')];
  for(const root of [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Programs')]){
    if(!root||!path.isAbsolute(root))continue;
    candidates.push(path.join(root,'Git','usr/bin/bash.exe'),path.join(root,'Git','bin/bash.exe'));
  }
  if(process.env.LOCALAPPDATA)candidates.push(path.join(process.env.LOCALAPPDATA,'Programs/Kimi Code/resources/windows-bash/bin/bash.exe'));
  return candidates.find(fileOk);
}
const supported=kind=>Object.hasOwn(entries,kind);
function validInstall(kind,id){
  return supported(kind) && typeof id==='string' && id.startsWith('v'+versions[kind]+'-') &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id.slice(versions[kind].length+2));
}
// A replacement download can finish before its key is saved. A working account
// stays pinned to the previous verified installation until the atomic save.
function managedRoot(dir,kind,installation) {
  if (!supported(kind)) return '';
  const base=path.resolve(dir,'clients',kind);
  try {
    const id=installation??JSON.parse(fs.readFileSync(path.join(base,'current.json'),'utf8')).id;
    if(validInstall(kind,id))return path.join(base,id);
  } catch {}
  return '';
}
// Explorer-launched MACS often does not inherit the Codex app's PATH.
// Query only this signed Windows package, once per process, and constrain the layout.
let desktopLocation;
function registeredCodex() {
  if(desktopLocation!==undefined)return desktopLocation;
  desktopLocation='';
  if(process.platform!=='win32'||!process.env.SystemRoot)return desktopLocation;
  try {
    const ps=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const root=require('node:child_process').execFileSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',
      "Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation"],
      {windowsHide:true,encoding:'utf8',timeout:3500,stdio:['ignore','pipe','ignore']}).trim();
    if(path.isAbsolute(root))desktopLocation=path.join(root,'app','resources');
  } catch {}
  return desktopLocation;
}
// Resolve only known layouts. Paths never come from HTTP, and detection reads only
// program metadata, not login files. Never launch a command found through PATH.
function locate(dir,kind,source,installation) {
  if (!supported(kind)) return null;
  const user=process.env.USERPROFILE, local=process.env.LOCALAPPDATA, roaming=process.env.APPDATA;
  let folder;
  if (source==='managed') folder=managedRoot(dir,kind,installation);
  const identity=source==='managed'&&folder?{installation:path.basename(folder)}:{};
  if (source==='npm' && roaming) folder=path.join(roaming,'npm');
  if (source==='system' && process.env.ProgramFiles) folder=path.join(process.env.ProgramFiles,'nodejs');
  if (kind==='codex' || kind==='kimi') {
    const hit=(file,version)=>{
      if (!file || !path.isAbsolute(file) || !fileOk(file)) return null;
      const entry=fs.realpathSync.native(file),stat=fs.statSync(entry);
      return {entry,...identity,version:version||'local',source,stamp:stat.size+'-'+Math.floor(stat.mtimeMs)};
    };
    try {
      if(source==='managed')return folder?hit(path.resolve(folder,entries[kind]),versions[kind]):null;
      if(source==='local' && user)return hit(path.join(user,'.local','bin',kind+'.exe'));
      if(source==='home' && user)return hit(path.join(user,kind==='codex'?'.codex':'.kimi-code','bin',kind+'.exe'));
      if(kind==='kimi')return null;
      if(folder) {
        const root=path.join(folder,'node_modules','@openai');
        for(const pkg of [path.join(root,'codex-win32-x64'),path.join(root,'codex','node_modules','@openai','codex-win32-x64'),path.join(root,'codex')]){
          const found=hit(path.join(pkg,codexBin)) || hit(path.join(pkg,codexBin.replace('/bin/','/codex/')));
          if(found)return found;
        }
      }
      if(source==='desktop' && process.env.ProgramFiles) {
        const base=path.join(process.env.ProgramFiles,'WindowsApps');
        const paths=(process.env.PATH||'').split(path.delimiter);
        if(!paths.some(p=>/OpenAI\.Codex_.*\\app\\resources$/i.test(p)&&fileOk(path.join(p,'codex.exe'))))paths.push(registeredCodex());
        for(const item of paths){
          if(path.isAbsolute(item) && /^OpenAI\.Codex_[\d.]+_x64__2p2nqsd0c76g0\\app\\resources$/i.test(path.relative(base,item))){
            const found=hit(path.join(item,'codex.exe'));if(found)return found;
          }
        }
      }
    } catch {}
    return null;
  }
  if (kind==='dsh') {
    if (source==='desktop' && local) folder=path.join(local,'Programs','DSH Desktop','resources','app');
    if (source==='next' && local) folder=path.join(local,'Programs','DSH NEXT','resources','app');
    if (source==='profile' && user) folder=path.join(user,'.dsh','profiles');
  }
  if (!folder || !path.isAbsolute(folder)) return null;
  try {
    const pkg=path.join(folder,'node_modules',programs[kind]);
    const meta=JSON.parse(fs.readFileSync(path.join(pkg,'package.json'),'utf8'));
    if(meta.name!==programs[kind] || typeof meta.version!=='string'|| !/^\d+\.\d+\.\d+[-a-z0-9.]{0,42}$/i.test(meta.version)) return null;
    if(source==='managed' && meta.version!==versions[kind]) return null;
    const entry=fs.realpathSync.native(path.resolve(folder,entries[kind]));
    if (!fs.statSync(entry).isFile()) return null;
    const stat=fs.statSync(entry);
    return {entry,...identity,version:meta.version,source,stamp:stat.size+'-'+Math.floor(stat.mtimeMs)};
  } catch {return null;}
}
function choices(dir,kind) {
  const result=[],seen=new Set();
  for (const source of ['managed','local','home','npm','system','desktop','next','profile']) {
    const hit=locate(dir,kind,source);
    if (hit && !seen.has(hit.entry.toLowerCase())) {
      seen.add(hit.entry.toLowerCase());
      result.push({source,version:hit.version});
    }
  }
  return result;
}
// Only pass OS/tool variables to the vendor process. Do not inherit credentials,
// CLI profile overrides, npm/Node preloads or app-level settings from the host.
function childEnv(base,kind) {
  const home=path.resolve(base,'client-home',kind);
  const env={};
  for (const k of ['SystemRoot','WINDIR','SystemDrive','ComSpec','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE',
    'ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','LANG','LC_ALL','TZ','USERNAME','USERDOMAIN','OS']) {
    if (process.env[k]) env[k]=process.env[k];
  }
  Object.assign(env,{HOME:home,USERPROFILE:home,HOMEDRIVE:path.parse(home).root.slice(0,2),HOMEPATH:home.slice(2),
    APPDATA:path.join(home,'Roaming'),LOCALAPPDATA:path.join(home,'Local'),TEMP:path.join(home,'Temp'),TMP:path.join(home,'Temp'),
    PATH:[path.dirname(process.execPath),process.env.PATH].filter(Boolean).join(path.delimiter)});
  for (const dir of [env.APPDATA,env.LOCALAPPDATA,env.TEMP]) fs.mkdirSync(dir,{recursive:true});
  if (kind==='dsh') {
    env.DSH_HOME=path.join(home,'.dsh');
    env.DSH_AGENTS_HOME=path.join(home,'.agents');
    env.DSH_TELEMETRY_DISABLED='1';
    const profile=path.join(env.DSH_HOME,'profiles','acp');
    fs.mkdirSync(profile,{recursive:true});
    const manifest={name:'dsh-profile-acp',private:true,dependencies:{},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-acp-app']}}};
    for (const [name,body] of [['package.json',JSON.stringify(manifest)+'\n'],['cordis.yml','[]\n'],['cordis.patch.yml','[]\n']]) {
      const file=path.join(profile,name);
      if (!fs.existsSync(file)) fs.writeFileSync(file,body,{flag:'wx'});
    }
  } else if (kind==='codex') {
    env.CODEX_HOME=path.join(home,'.codex');
    fs.mkdirSync(env.CODEX_HOME,{recursive:true});
  } else if (kind==='kimi') {
    env.KIMI_CODE_HOME=path.join(home,'.kimi-code');
    fs.mkdirSync(env.KIMI_CODE_HOME,{recursive:true});
    fs.writeFileSync(path.join(env.KIMI_CODE_HOME,'region'),'mainland-cn');
    env.DO_NOT_TRACK='1';
  } else if (kind==='mcode') {
    env.MCODE_DISABLE_TELEMETRY='1';
    env.MCODE_DISABLE_EVAL_CAPTURE='1';
    env.DO_NOT_TRACK='1';
  }
  return env;
}
module.exports={validInstall,versions,entries,ids,labels,gitBash,childEnv,locate,choices,supported};
