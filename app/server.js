'use strict';
/*
 * 多 AI 协作群聊 —— 总入口（零依赖）
 * 启动：node server.js   然后打开 http://127.0.0.1:8787
 * 每个群聊是一个独立的引擎进程（engine.js），这里负责：列出/新建群聊、提供页面、把请求转给对应引擎。
 */
const http = require('http');
const fs = require('fs');
const { randomUUID } = require('node:crypto');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const chatFiles = require('./attachments');
const DATA_DIR = process.env.MACS_DATA_DIR ? path.resolve(process.env.MACS_DATA_DIR) : path.join(ROOT, 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const INDEX = path.join(DATA_DIR, 'chats.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 8787;
const scad=require('./openscad');
function toolsRequest(req,max) {
  const host=req.headers.host;
  return ['127.0.0.1:'+PORT,'localhost:'+PORT].includes(host) && req.headers.origin==='http://'+host &&
    req.method==='POST' && req.headers['x-macs-tools']==='1' && /^application\/json(?:;|$)/i.test(req.headers['content-type'] || '') &&
    Number(req.headers['content-length'])>0 && Number(req.headers['content-length'])<=max;
}
// This profile is display-only, shared across chats in one local MACS data directory.
// It is never copied to engine state, an agent prompt or preferences exports.
const PERSONAL_FILE = path.join(DATA_DIR, 'user-profile.json');
const PROFILE_LIMIT = 260 * 1024;
function cleanPersonal(value) {
  if (!value || typeof value.name !== 'string' || typeof value.showName !== 'boolean' ||
      !Number.isSafeInteger(value.version) || value.version < 0 || value.version >= Number.MAX_SAFE_INTEGER) return null;
  const name = value.name.trim(), photo = value.photo;
  if (name.length > 160 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      Array.from(new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(name)).length > 24) return null;
  if (photo !== '' && photo !== 'default') {
    // The client always decodes and re-encodes the cropped square as WebP.
    if (typeof photo !== 'string' || photo.length > 256 * 1024 ||
        !/^data:image\/webp;base64,[a-z0-9+/]+={0,2}$/i.test(photo)) return null;
    const raw=Buffer.from(photo.slice(23),'base64');
    if (raw.length < 30 || raw.toString('latin1',0,4)!=='RIFF' || raw.toString('latin1',8,12)!=='WEBP' ||
        raw.readUInt32LE(4)+8!==raw.length) return null;
    const type=raw.toString('latin1',12,16);
    if (type==='VP8 ') {
      if ((raw.readUInt16LE(26)&16383)!==320 || (raw.readUInt16LE(28)&16383)!==320) return null;
    } else if (type==='VP8L') {
      const size=raw.readUInt32LE(21);
      if (raw[20]!==47 || (size&16383)!==319 || ((size>>>14)&16383)!==319) return null;
    } else if (type==='VP8X') {
      if (raw[20]&2 || raw.readUIntLE(24,3)!==319 || raw.readUIntLE(27,3)!==319) return null;
    } else return null;
  }
  return {name,photo,showName:value.showName,version:value.version};
}
function currentPersonal() {
  try {
    if (fs.statSync(PERSONAL_FILE).size > PROFILE_LIMIT) throw Error('profile');
    const data=cleanPersonal(JSON.parse(fs.readFileSync(PERSONAL_FILE,'utf8')));
    if (!data) throw Error('profile');
    return data;
  } catch (e) {
    if (e.code==='ENOENT') return {name:'',photo:'default',showName:true,version:0};
    throw e;
  }
}
async function personalRequest(req,res) {
  const host=req.headers.host;
  const fail=(code,status=400)=>sendJson(res,{ok:false,code},status);
  if (!['127.0.0.1:'+PORT,'localhost:'+PORT].includes(host) || req.headers['x-macs-settings']!=='1' ||
      (req.headers.origin && req.headers.origin!=='http://'+host) ||
      (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site']))) return fail('LOCAL_ONLY',403);
  if (!['GET','POST'].includes(req.method)) return fail('METHOD',405);
  let profile;
  if (req.method==='POST') {
    if (req.headers.origin!=='http://'+host || !/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) return fail('LOCAL_ONLY',403);
    if (!(Number(req.headers['content-length'])>0 && Number(req.headers['content-length'])<=PROFILE_LIMIT)) return fail('SIZE',413);
    try { profile=cleanPersonal(JSON.parse((await readBody(req)).toString('utf8'))); } catch {}
    if (!profile) return fail('INVALID');
  }
  let current;
  try { current=currentPersonal(); } catch { return fail('READ',500); }
  if (profile) {
    if (profile.version!==current.version) return fail('CHANGED',409);
    profile.version++;
    const tmp=PERSONAL_FILE+'.'+process.pid+'.tmp';
    try {
      fs.writeFileSync(tmp,JSON.stringify(profile),{encoding:'utf8',mode:0o600,flag:'wx',flush:true});
      fs.renameSync(tmp,PERSONAL_FILE);
      current=profile;
    } catch (e) {
      if(e.code!=='EEXIST')try { fs.unlinkSync(tmp); } catch {}
      return fail('WRITE',500);
    }
  }
  return sendJson(res,{ok:true,profile:current,hasDefault:false});
}

function groupSetup(j) {
  const catalog=JSON.parse(fs.readFileSync(path.join(ROOT,'config.json'),'utf8')).members || [];
  const ids=new Set(catalog.filter(m=>m.enabled!==false&&!clients.stores[m.kind]?.status().issue).map(m=>String(m.id)));
  const openscad=scad.settings(j?.openscad), members=j?.members;
  if (!Array.isArray(members) || members.some(id=>!ids.has(id)) || new Set(members).size!==members.length ||
      !openscad || (!members.length && (!openscad.enabled || openscad.policy==='deny')) || typeof j.allowWrite!=='boolean') return null;
  return {groupMembers:members,openscad,mode:j.allowWrite?'write':'read'};
}

const engines = {};
const serviceKinds={GPT:'codex',DSH:'dsh',MiniMax:'mcode',Kimi:'kimi'};
const config=JSON.parse(fs.readFileSync(path.join(ROOT,'config.json'),'utf8'));
const strict=true;
const channel=randomUUID();
const clients=require('./client-service').createService(DATA_DIR,config,strict,clearBalance);
function clearBalance(id){
  balanceCache={at:0,data:null};
  balanceGeneration++;
  delete lastGoodBalances[id];
  try{fs.unlinkSync(BALANCE_CACHE_FILE);}catch{}
}
function binding(id){return clients.stores[serviceKinds[id]]?.status();}
function billAccount(id){
  const info=binding(id);
  if(info?.linked)return clients.stores[info.kind].active();
  throw new Error('请先接入该服务');
}
function unavailable(id){
  const a=binding(id);
  const setup=!a?.linked||!!a.issue;
  const official=a?.mode==='official';
  if(!setup && official && ['MiniMax','DSH'].includes(id))return null;
  const provider=setup||official?id:'自定义接口';
  return {id,member:id,provider,label:provider,ok:false,state:setup?'setup':'unsupported',
    error:setup?'请先在服务连接中完成接入。':'请在服务商后台查看余额',unconfigured:setup};
}
function keyVersions() {
  return Object.fromEntries(Object.keys(serviceKinds).map(id=>{
    const link=binding(id);
    return [id,link?.linked?link.version:'unlinked'];
  }));
}
function sameKeys(data, versions) {
  return Object.keys(serviceKinds).every(id => {
    const before=data.keyVersions?.[id];
    return versions[id] !== 'invalid' && before === versions[id];
  });
}

function loadIndex() {
  try { const j = JSON.parse(fs.readFileSync(INDEX, 'utf8')); return Array.isArray(j) ? j : []; } catch (e) { return []; }
}
function saveIndex(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(INDEX, JSON.stringify(list, null, 2));
}
function chatDir(id) { return path.join(CHATS_DIR, path.basename(String(id))); }
function readState(id) {
  try { return JSON.parse(fs.readFileSync(path.join(chatDir(id), 'state.json'), 'utf8')); } catch (e) { return {}; }
}

const BALANCE_TTL = 60000;
const BALANCE_CACHE_FILE = path.join(DATA_DIR, 'balance-last.json');
let balanceCache = { at: 0, data: null };
let lastGoodBalances = {};
let balanceRefreshing = false, balanceGeneration = 0;

function loadBalanceCache() {
  try {
    const j = JSON.parse(fs.readFileSync(BALANCE_CACHE_FILE, 'utf8'));
    if (j?.managed===2 && Array.isArray(j.providers) && j.providers.length===4 && sameKeys(j,keyVersions())) {
      balanceCache = { at: Date.parse(j.at) || 0, data: j };
      for (const p of j.providers) { if (p.ok) lastGoodBalances[p.id] = p; }
    }
  } catch (e) {}
}
function saveBalanceCache(data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BALANCE_CACHE_FILE, JSON.stringify(data));
  } catch (e) {}
}

async function fetchJson(url, headers, timeoutMs) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { redirect: 'error', headers: headers || {}, signal: AbortSignal.timeout(timeoutMs || 15000) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) {}
      return { status: r.status, json, text };
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise(r => setTimeout(r, 400));
    }
  }
  throw lastErr;
}

async function getBalances(force){
  const generation=balanceGeneration;
  const base=await getStoredBalances(force);
  if(generation!==balanceGeneration)return getBalances(false);
  return base;
}
async function getStoredBalances(force) {
  const now = Date.now();
  // 有旧值就秒回，同时在后台更新；页面随后再拉一次新值
  if (!force && balanceCache.data) {
    const old = now - balanceCache.at >= BALANCE_TTL;
    if (old && !balanceRefreshing) {
      balanceRefreshing = true;
      getStoredBalances(true).catch(() => {}).finally(() => { balanceRefreshing = false; });
    }
    return Object.assign({}, balanceCache.data, { refreshing: old });
  }
  const versions = keyVersions(), generation = balanceGeneration;
  const out={at:new Date().toISOString(),providers:[unavailable('GPT'),unavailable('Kimi')],keyVersions:versions,managed:2};

  // DeepSeek（DSH 用官方 API）
  if(unavailable('DSH'))out.providers.push(unavailable('DSH'));
  else try {
    const account = billAccount('DSH');
    const r = await fetchJson(account.endpoint + '/user/balance', { Authorization: 'Bearer ' + account.key });
    if (r.status !== 200 || !r.json) throw new Error('DeepSeek 返回 HTTP ' + r.status);
    const infos = r.json.balance_infos || [];
    const info = infos.find(x => x.currency === 'CNY') || infos[0] || {};
    out.providers.push({
      id: 'DSH', member: 'DSH', provider: 'DeepSeek', label: 'DeepSeek', ok: true,
      currency: info.currency || 'CNY', amount: info.total_balance || '0.00',
      detail: '充值 ' + (info.topped_up_balance || '0.00') + '，赠送 ' + (info.granted_balance || '0.00')
    });
  } catch (e) {
    out.providers.push({ id: 'DSH', member: 'DSH', provider: 'DeepSeek', label: 'DeepSeek', ok: false, error: e.message });
  }

  // MiniMax 开放平台（按量 API）：官方余额接口 /account/query_balance
  if(unavailable('MiniMax'))out.providers.push(unavailable('MiniMax'));
  else try {
    const account = billAccount('MiniMax');
    const key=account.key,origin=new URL(account.endpoint).origin;
    const r = await fetchJson(origin + '/account/query_balance', { Authorization: 'Bearer ' + key, Accept: 'application/json' });
    if (r.status !== 200 || !r.json) throw new Error('MiniMax 返回 HTTP ' + r.status);
    if (r.json.base_resp && r.json.base_resp.status_code !== 0) throw new Error('MiniMax 余额查询失败，请检查密钥和账户权限');
    out.providers.push({
      id: 'MiniMax', member: 'MiniMax', provider: 'MiniMax 开放平台', label: 'MiniMax API', ok: true,
      currency: 'CNY', amount: r.json.available_amount || '0.00',
      detail: '现金 ¥' + (r.json.cash_balance || '0.00') + '，代金券 ¥' + (r.json.voucher_balance || '0.00') + '，欠费 ¥' + (r.json.owed_amount || '0.00')
    });
  } catch (e) {
    out.providers.push({ id: 'MiniMax', member: 'MiniMax', provider: 'MiniMax 开放平台', label: 'MiniMax API', ok: false, error: e.message });
  }

  // 失败的项如果有上一次成功值，就先用上次的值顶上，并在页面标记“上次”
  // 切换期间完成的旧请求不能回填新账户的缓存，包括切换后立刻恢复默认的情形。
  if (generation !== balanceGeneration) return getStoredBalances(false);
  out.providers = out.providers.map(p => {
    if(p.state||p.unconfigured)return p;
    if (p.ok) {
      lastGoodBalances[p.id] = { id: p.id, member: p.member, provider: p.provider, label: p.label, ok: true, currency: p.currency, amount: p.amount, detail: p.detail, at: out.at };
      return p;
    }
    const g = lastGoodBalances[p.id];
    if (!g) return p;
    return Object.assign({}, g, { stale: true, error: p.error });
  });

  const order={GPT:0,DSH:1,MiniMax:2,Kimi:3};
  out.providers.sort((a, b) => (order[a.id] == null ? 9 : order[a.id]) - (order[b.id] == null ? 9 : order[b.id]));
  balanceCache = { at: now, data: out };
  saveBalanceCache(out);
  return out;
}
function mtimeOf(id) {
  let t = 0;
  for (const f of ['state.json', 'transcript.jsonl']) {
    try { t = Math.max(t, fs.statSync(path.join(chatDir(id), f)).mtimeMs); } catch (e) {}
  }
  return t;
}
// Only the desktop folder picker writes WorkspaceParent. Never take a path from HTTP.
function defaultWorkspaceParent() {
  try {
    const raw = fs.readFileSync(path.join(DATA_DIR, 'desktop-preferences.json'), 'utf8');
    const value = JSON.parse(raw.replace(/^\uFEFF/, '')).WorkspaceParent;
    if (typeof value === 'string' && path.isAbsolute(value)) return value;
  } catch {}
  return '';
}
function newChat(title, usePreference = true, setup = null) {
  const id = 'c' + Date.now().toString(36) + Math.floor(Math.random() * 46656).toString(36);
  // A new blank workspace waits for an explicit selection. Never alter a saved/legacy group.
  const initial = { title: title || '新群聊', ...(setup ?? {groupMembers:[],needsRoster:true}) };
  const parent = usePreference && defaultWorkspaceParent();
  if (parent) {
    // One new, empty directory per group. Never reuse an existing folder or recreate a missing parent.
    const workspace = path.join(parent, 'MACS-' + id);
    fs.mkdirSync(workspace);
    initial.workspace = workspace;
  }
  fs.mkdirSync(chatDir(id), { recursive: true });
  fs.writeFileSync(path.join(chatDir(id), 'state.json'), JSON.stringify(initial, null, 2));
  const list = loadIndex();
  list.push({ id, createdAt: new Date().toISOString() });
  saveIndex(list);
  return id;
}
function migrate() {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  let list = loadIndex();
  const legacy = ['transcript.jsonl', 'state.json', '聊天记录.md'].filter(f => fs.existsSync(path.join(DATA_DIR, f)));
  if (legacy.length && !list.length) {
    const id = 'c' + Date.now().toString(36);
    const dir = chatDir(id);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of legacy) { try { fs.renameSync(path.join(DATA_DIR, f), path.join(dir, f)); } catch (e) {} }
    list = [{ id, createdAt: new Date().toISOString() }];
    saveIndex(list);
  }
  if (!list.length) {
    try { newChat('新群聊'); } catch { newChat('新群聊', false); }
  }
}

function ensureEngine(id) {
  let e = engines[id];
  if (e && e.port) return Promise.resolve(e.port);
  if (e && e.starting) return e.starting;
  e = engines[id] = { child: null, port: 0, starting: null };
  e.starting = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'engine.js')], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { ENGINE_DATA_DIR: chatDir(id), MACS_PROVIDER_DIR: DATA_DIR, ENGINE_CHANNEL:channel, ENGINE_PORT: '0', PARENT_PID: String(process.pid) })
    });
    e.child = child;
    let buf = '';
    const timer = setTimeout(() => reject(new Error('群聊引擎启动超时')), 30000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !e.port) { e.port = Number(m[1]); clearTimeout(timer); resolve(e.port); }
    });
    child.stderr.on('data', () => {});
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', () => { if (engines[id] === e) delete engines[id]; });
  });
  return e.starting;
}

function sendJson(res, obj, status) {
  res.writeHead(status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function forward(req, res, port, targetPath, bodyBuf, extra) {
  const headers = {...req.headers,'x-macs-engine':channel};
  delete headers.host;
  if (bodyBuf) headers['content-length'] = String(bodyBuf.length);
  const p = http.request({ host: '127.0.0.1', port, method: req.method, path: targetPath, headers }, r => {
    if (!extra) { res.writeHead(r.statusCode, r.headers); return r.pipe(res); }
    let data = '';
    r.setEncoding('utf8');
    r.on('data', d => { data += d; });
    r.on('end', () => {
      let j = {};
      try { j = JSON.parse(data); } catch (e) {}
      Object.assign(j, extra);
      try { sendJson(res, j, r.statusCode); } catch (e) { try { res.end(); } catch (e2) {} }
    });
  });
  p.on('error', e => { if (!res.headersSent) sendJson(res, { error: '群聊引擎没响应：' + e.message }, 502); else res.end(); });
  if (bodyBuf) p.end(bodyBuf); else req.pipe(p);
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const host=req.headers.host;
  if(!['127.0.0.1:'+PORT,'localhost:'+PORT].includes(host) ||
     (req.headers.origin && req.headers.origin!=='http://'+host) ||
     (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) ||
     (!['GET','HEAD'].includes(req.method) && req.headers.origin!=='http://'+host))
    return sendJson(res,{error:'请从 MACS 本机窗口操作。'},403);
  if (p==='/api/personal') return personalRequest(req,res);
  if(p==='/api/clients'){
    const host=req.headers.host;
    if (!['127.0.0.1:'+PORT,'localhost:'+PORT].includes(host)||req.headers['x-macs-settings']!=='1'||
      (req.headers.origin&&req.headers.origin!=='http://'+host)||
      (req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site'])))
      return sendJson(res,{code:'origin'},403);
    if(req.method==='GET')return sendJson(res,clients.read());
    if(req.method!=='POST'||req.headers.origin!=='http://'+host||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')||
       !(Number(req.headers['content-length'])>0 && Number(req.headers['content-length'])<=16384))
      return sendJson(res,{code:'request'},403);
    let data;
    try{data=JSON.parse((await readBody(req)).toString('utf8'));}catch{return sendJson(res,{code:'request'},400);}
    try{return sendJson(res,await clients.perform(data));}
    catch(e){return sendJson(res,{code:e.setupCode||'storage'},e.status||400);}
  }
  if (req.method==='GET' && ['/clients.js','/clients.css','/tools.js','/tools.css' ,'/attachments.js','/attachments.css','/election.js','/election.css'].includes(p)) {
    res.writeHead(200, {'Content-Type':p.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8','Cache-Control':'no-store'});
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR,p.slice(1))));
  }
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    let html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(html);
  }
  if (req.method === 'GET' && p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && p.startsWith('/avatars/')) {
    if(!/^\/avatars\/(?:app-icon|gpt|dsh|kimi|minimax)\.png$/.test(p))return sendJson(res,{},404);
    const f=path.join(PUBLIC_DIR,'avatars',path.basename(p));
    const type='image/png';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(f));
  }
  if (/^\/api\/(?:gpt|deepseek|minimax)-key$/.test(p))return sendJson(res,{error:'请在服务连接中管理。'},404);
  if (p === '/api/balance' && req.method==='GET') {
    try { return sendJson(res, await getBalances(u.searchParams.get('force') === '1')); }
    catch { return sendJson(res, { error: '余额查询失败' }, 500); }
  }
  if (p === '/api/chats') {
    if (req.method === 'POST') {
      if (Number(req.headers['content-length'])>0 || req.headers['transfer-encoding']) {
        if (!toolsRequest(req,8192)) return sendJson(res,{error:'请从 MACS 创建群聊。'},403);
        let j, setup;
        try { j=JSON.parse((await readBody(req)).toString('utf8')); setup=groupSetup(j); } catch {}
        if (!setup) return sendJson(res,{error:'请选择可用成员或工具。'},400);
        try { return sendJson(res,{ok:true,id:newChat(String(j.title || '').trim().slice(0,80),true,setup)}); }
        catch { return sendJson(res,{code:'CHAT_CREATE_FAILED',error:'无法创建群聊，请检查工作区和存储权限。'},409); }
      }
      try { return sendJson(res, { ok: true, id: newChat('新群聊') }); }
      catch { return sendJson(res, { code: 'CHAT_CREATE_FAILED', error: '无法创建群聊，请检查默认工作区和存储权限。' }, 409); }
    }
    const chats = loadIndex().map(c => {
      const st = readState(c.id);
      return {
        id: c.id, createdAt: c.createdAt, updatedAt: mtimeOf(c.id),
        title: c.title || st.title || (st.project && st.project.goal) || '新群聊',
        archived: !!c.archived,
        phase: st.phase || 'idle', lastId: st.nextId ? st.nextId - 1 : 0
      };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
    return sendJson(res, { chats });
  }
  if (req.method === 'POST' && (p === '/api/chats/rename' || p === '/api/chats/archive')) {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const list = loadIndex();
    const item = list.find(c => c.id === j.id);
    if (!item) return sendJson(res, { error: '没有这个群聊' }, 404);
    if (p === '/api/chats/rename') {
      const title = String(j.title == null ? '' : j.title).trim().slice(0, 80);
      if (!title) return sendJson(res, { error: '标题不能为空' }, 400);
      item.title = title;
    } else {
      item.archived = !!j.archived;
    }
    saveIndex(list);
    return sendJson(res, { ok: true });
  }
  if (!p.startsWith('/api/')) return sendJson(res, { error: 'not found' }, 404);

  let id = u.searchParams.get('chat');
  const list = loadIndex();
  const uploading = p===chatFiles.route;
  if (uploading || p.startsWith(chatFiles.route+'/')) {
    if (!chatFiles.allowed(req,PORT) || req.method!==(uploading?'POST':'GET'))
      return sendJson(res,{error:'请从 MACS 操作附件。'},403);
    if (!id || u.searchParams.getAll('chat').length!==1 || !list.some(c=>c.id===id))
      return sendJson(res,{error:'找不到该群聊。'},404);
  }
  if (p==='/api/chats/setup') {
    if (!toolsRequest(req,8192)) return sendJson(res,{error:'请从 MACS 创建群聊。'},403);
    if (!id || u.searchParams.getAll('chat').length!==1 || !list.some(c=>c.id===id && !c.archived))
      return sendJson(res,{error:'找不到该群聊。'},404);
  }
  if (p==='/api/tools/openscad' || p==='/api/election'||p==='/api/kimi-approval') {
    if (!toolsRequest(req,p==='/api/election'?32768:120000)) return sendJson(res,{error:'请从 MACS 操作。'},403);
    if (!id || !list.some(c=>c.id===id)) return sendJson(res,{error:'找不到该群聊。'},404);
  }
  if (!id || !list.find(c => c.id === id)) {
    try { id = list.length ? list[list.length - 1].id : newChat('新群聊'); }
    catch { return sendJson(res, { code: 'CHAT_CREATE_FAILED', error: '无法创建群聊，请检查默认工作区和存储权限。' }, 409); }
  }

  let bodyBuf = null;
  if (req.method === 'POST' && (p === '/api/user' || uploading)) {
    let text = '';
    if (uploading) {
      try { ({raw:bodyBuf,text}=await chatFiles.receive(req)); }
      catch (e) { return sendJson(res,{error:e.status?e.message:'接收附件失败。'},e.status||400); }
    } else {
      bodyBuf = await readBody(req);
      try { text = String(JSON.parse(bodyBuf.toString('utf8')).text || ''); } catch (e) {}
    }
    // 已经有项目的群聊里再开 /task：自动新建一个群聊
    if (/^\/task\b/i.test(text.trim()) && readState(id).project) {
      const previous=readState(id);
      // 新任务沿用选择的成员和工具，但不继承写入许可。
      const setup={};
      if (Array.isArray(previous.groupMembers)) setup.groupMembers=previous.groupMembers;
      if (scad.settings(previous.openscad)) setup.openscad=scad.settings(previous.openscad);
      for(const k of ['electionSettings','capOverrides','settings']) {
        if(previous[k] && typeof previous[k]==='object') setup[k]=previous[k];
      }
      try { id = newChat('新群聊',true,setup); }
      catch { return sendJson(res, { code: 'CHAT_CREATE_FAILED', error: '无法创建群聊，请检查默认工作区和存储权限。' }, 409); }
    }
  }
  u.searchParams.delete('chat');
  const target = u.pathname + (u.search || '');
  let port;
  try { port = await ensureEngine(id); }
  catch (e) { return sendJson(res, { error: String(e.message || e) }, 500); }
  forward(req, res, port, target, bodyBuf, bodyBuf ? { chat: id } : null);
}

function killEngines() {
  clients.cancelAll();
  for (const id of Object.keys(engines)) { try { engines[id].child.kill(); } catch (e) {} }
}
process.on('exit', killEngines);
process.on('SIGINT', () => { killEngines(); process.exit(0); });
process.on('SIGTERM', () => { killEngines(); process.exit(0); });

migrate();
loadBalanceCache();
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { try { sendJson(res, { error: String(e && e.message || e) }, 500); } catch (e2) {} });
});
let bindTries = 0;
server.on('error', e => {
  if (e.code === 'EADDRINUSE' && bindTries < 15) { bindTries++; setTimeout(() => server.listen(PORT, '127.0.0.1'), 1000); return; }
  if (e.code === 'EADDRINUSE') console.log('端口 ' + PORT + ' 已被占用：群聊可能已经在运行，直接打开 http://127.0.0.1:' + PORT + ' 即可。');
  else console.log('启动失败：' + e.message);
  process.exit(0);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log('群聊已启动：http://127.0.0.1:' + PORT);
  console.log('按 Ctrl+C 结束。');
});
