'use strict';
/*
 * 多 AI 协作群聊 —— 群聊引擎（一个群聊一个进程，由 server.js 启动和管理）
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = __dirname;
const chatFiles = require('./attachments');
const kimi = require('./kimi-kap');
const kimiRequests = new Set();
const DATA_DIR = process.env.ENGINE_DATA_DIR || path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const {applyProvider,providerError,redact}=require('./gpt-provider');
const providerDir=process.env.MACS_PROVIDER_DIR || DATA_DIR;
const channel=process.env.ENGINE_CHANNEL;
delete process.env.ENGINE_CHANNEL;
const managed=require('./managed-agents');
const links=managed.bindings(providerDir);
const electionRules = require('./election');
const radarRules = electionRules.radar;
const modelRadar = radarRules.openStore(providerDir);
const TRANSCRIPT = path.join(DATA_DIR, 'transcript.jsonl');
const MD_FILE = path.join(DATA_DIR, '聊天记录.md');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const PHASE_LABEL = { idle: '空闲', discuss: '讨论', elect: '选举领导', execute: '执行', done: '完成', stopped: '已叫停' };

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  raw.port = process.env.ENGINE_PORT !== undefined && process.env.ENGINE_PORT !== '' ? Number(process.env.ENGINE_PORT) : (Number(raw.port) || 8787);
  raw.limits = Object.assign({ maxDiscussRounds: 1, selfTimeoutSec: 120, codexTimeoutSec: 300, maxRework: 1, historyLimit: 40, historyCharLimit: 400, presenceWindowSec: 600, dshTimeoutSec: 600, mcodeTimeoutSec: 300 }, raw.limits || {});
  raw.projectTypes = raw.projectTypes || {};
  raw.plainRule = ['mention-only', 'decide', 'all-reply'].includes(raw.plainRule) ? raw.plainRule : 'decide';
  if (!raw.projectTypes['通用']) raw.projectTypes['通用'] = { '规划': 1, '编码': 1, '调试': 1, '文档': 1, '审查': 1 };
  raw.members = (raw.members || []).map(m => ({
    id: String(m.id), name: m.name || String(m.id), kind: ['codex', 'dsh', 'mcode', 'kimi', 'self'].includes(m.kind) ? m.kind : 'self',
    enabled: m.enabled !== false, optIn: m.optIn===true, model: m.model || '', models: Array.isArray(m.models) ? m.models.map(String) : [], effort: m.effort || 'low', caps: m.caps || {}, value:m.value, contextK:m.contextK, modelProfiles:m.modelProfiles
  }));
  return raw;
}

const PARENT_PID = Number(process.env.PARENT_PID) || 0;
if (PARENT_PID) { setInterval(() => { try { process.kill(PARENT_PID, 0); } catch (e) { process.exit(0); } }, 3000); }

const cfg = loadConfig();
const scad=require('./openscad');
const memberCatalog=cfg.members.filter(m=>m.enabled).map(({id,kind,optIn})=>({id,kind,...(optIn?{optIn:true}:{})}));
const knownMembers=cfg.members.slice();
function roster(){
  return memberCatalog.map(m=>{
    const c=links.info(m,true);
    return c?{...m,connection:{mode:c.mode,issue:c.issue}}:m;
  });
}
const MCODE_DEFAULT_MODEL='';
fs.mkdirSync(DATA_DIR, { recursive: true });

const messages = [];
const state = {
  phase: 'idle', halted: false, haltReason: '', project: null, round: 0,
  leader: null, scores: {}, performance: {}, metrics: {}, capOverrides: {}, fileDecisions: {}, tasks: [], pendingVeto: false, stoppedIn: '', sessions: {}, seen: {}, sessionModes: {}, settings: {}, title: '',
  mode: 'read', detailedReplies: false, workspace: path.join(DATA_DIR, 'workspace'), nextId: 1
};

let flowRunning = false;
let abortFlag = false;
const runningChildren = new Set();
let resumeWaiters = [];
const lastSeen = {};
const flowWaiters = [];
const httpWaiters = [];

function loadAll() {
  const loadWarnings = [];
  let badLines = 0;
  if (fs.existsSync(TRANSCRIPT)) {
    for (const line of fs.readFileSync(TRANSCRIPT, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { messages.push(JSON.parse(line)); } catch (e) { badLines++; }
    }
  }
  if (fs.existsSync(STATE_FILE)) {
    try { Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); }
    catch (e) {
      let saved = '';
      try {
        const bak = STATE_FILE + '.bad-' + new Date().toISOString().replace(/[:.]/g, '-');
        fs.renameSync(STATE_FILE, bak);
        saved = '，原文件已改名留底：' + path.basename(bak);
      } catch (e2) { saved = '，原文件改名也失败了，请先别继续用这个群'; }
      loadWarnings.push('启动时 state.json 读不出来（' + String(e.message).slice(0, 120) + '）' + saved + '。任务板、领导、会话编号可能回到默认值。');
    }
  }
  if (badLines) loadWarnings.push('启动时发现 ' + badLines + ' 条损坏的聊天记录行，已跳过；记录文件本身没有改动。');
  const maxId = messages.length ? messages[messages.length - 1].id : 0;
  state.nextId = Math.max(Number(state.nextId) || 1, maxId + 1);
  if (!fs.existsSync(MD_FILE)) { try { fs.writeFileSync(MD_FILE, messages.map(mdLine).join('')); } catch (e) {} }
  delete state.draft; // A legacy pending confirmation must never replay an old message or its files.
  const reattach = election.restore();
  state.halted = false; state.haltReason = ''; state.pendingVeto = false;
  state.detailedReplies = state.detailedReplies === true;
  state.openscad=scad.settings(state.openscad) || scad.defaults();
  // Preserve explicit memberships. Only the two original providers can belong to
  // older chats from before rosters were stored. Never opt in a new provider.
  if (!Array.isArray(state.groupMembers)) {
    const used=!!(messages.length || state.project);
    state.groupMembers=used?knownMembers.filter(m=>['dsh','mcode'].includes(m.kind)).map(m=>m.id):[];
    state.needsRoster=!used;
  }
  delete state.followConnections;
  cfg.members=knownMembers.filter(m=>m.enabled && state.groupMembers.includes(m.id));
  for(const id of Object.keys(memberStatus))if(!cfg.members.some(m=>m.id===id))delete memberStatus[id];
  state.sessions = state.sessions || {}; state.seen = state.seen || {}; state.sessionModes = state.sessionModes || {}; state.settings = state.settings || {};
  state.metrics = state.metrics || {}; state.capOverrides = state.capOverrides || {}; state.fileDecisions = state.fileDecisions || {};
  initDeliveries();
  if (!state.title && state.project && state.project.goal) state.title = String(state.project.goal).slice(0, 30);
  if (!reattach && (['discuss', 'elect', 'execute'].includes(state.phase))) { state.stoppedIn = state.phase; state.phase = 'stopped'; }
  if (reattach) queueMicrotask(()=>continueFlow(true));
  try { if (!fs.existsSync(state.workspace)) fs.mkdirSync(state.workspace, { recursive: true }); } catch (e) {}
  for (const w of loadWarnings) { try { post('system', 'system', w); } catch (e) {} }
}

function saveState() {
  // 先写临时文件再改名：写到一半崩溃/断电时，旧的 state.json 仍然完整
  try {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
    return true;
  } catch (e) { return false; }
}

const memberStatus = {};
const memberChains = {};
// A short, isolated reply must not take the worker's session or overwrite its status.
const projectReplies = new Map();
const activeJobs = new Map();
function withMember(id, fn) {
  const prev = memberChains[id] || Promise.resolve();
  const p = prev.then(fn);
  memberChains[id] = p.then(() => {}, () => {});
  return p;
}
function setStatus(id, s, note) { memberStatus[id] = { s: s, note: note || '', since: Date.now() }; }
cfg.members.forEach(m => setStatus(m.id, 'idle', ''));
function whatOf(opts) {
  if (opts && opts.what) return opts.what;
  const t = (opts && opts.type) || 'say';
  if (t === 'assign') return '拆任务';
  if (t === 'deliver') return '做任务 ' + ((opts && opts.task) || '');
  if (t === 'review') return '验收 ' + ((opts && opts.task) || '');
  if (state.phase === 'discuss') return '讨论';
  if (state.phase === 'elect') return '选举领导';
  if (state.phase === 'execute') return '执行中';
  return '回应';
}

function phaseLabel() {
  if (state.phase === 'discuss') return '讨论 第' + state.round + '轮';
  return PHASE_LABEL[state.phase] || state.phase;
}
function activeMembers() { return cfg.members.filter(m => m.enabled); }
function electOnSend() { return state.electionSettings.enabled && activeMembers().length > 1; }
const DISPLAY_NAME = { GPT: 'ChatGPT', DSH: 'DeepSeek', MiniMax: 'MiniMax' };
function dn(id) { return DISPLAY_NAME[id] || id; }
const MEMBER_ALIASES = { chatgpt: 'gpt', deepseek: 'dsh', 'deepseek-harness': 'dsh', '月之暗面':'kimi', 'kimi-code':'kimi' };
function memberById(id) {
  const k = String(id || '').toLowerCase();
  return cfg.members.find(m => m.id.toLowerCase() === (MEMBER_ALIASES[k] || k));
}
function memberMentionNames(m) {
  const id = m.id.toLowerCase();
  return [id].concat(Object.keys(MEMBER_ALIASES).filter(a => MEMBER_ALIASES[a] === id));
}

// 每个群聊各自的模型/强度覆盖；读不到就用 config.json 的默认值
const EFFORT_CHOICES = {
  codex: ['low', 'medium', 'high', 'xhigh', 'ultra'],
  mcode: ['low', 'medium', 'high', 'xhigh', 'max'],
  dsh: ['off', 'low', 'high', 'max'],
  self: []
};
// DSH 的模型值是 ACP 的 JSON 字符串，不能当普通名字传
const DSH_MODELS = [
  { value: '["deepseek-official","deepseek-flash"]', label: 'DeepSeek-V4.1-Flash' },
  { value: '["deepseek-official","deepseek-v4-pro"]', label: 'DeepSeek-V4-Pro' }
];
function customModels(m) {return managed.options(m,links.info(m),EFFORT_CHOICES[m.kind]||[]);}
function modelLabel(member, value) {
  const custom=customModels(member);
  if(custom)return custom.find(o=>o.value===value)?.label||String(value||'');
  const v = String(value || '');
  if (member.kind === 'dsh') {
    const o = DSH_MODELS.find(x => x.value === v);
    if (o) return o.label;
  }
  return v.indexOf('/') >= 0 ? v.split('/').pop() : v;
}
function effortChoices(member,model) {
  const custom=customModels(member);
  if(custom)return custom.find(o=>o.value===model)?.efforts||[];
  return member.kind==='kimi' ? kimi.option(model)?.efforts || [] : EFFORT_CHOICES[member.kind] || [];
}
// Resolve the same adapter default as the request, including an empty MiniMax selector.
function radarIdentity(member,account) {
  let model=effModel(member);
  if(!model && member.kind==='mcode')model=member.models[0]||'';
  const label=modelLabel(member,model);
  const key=member.kind+':'+(label || '@default/'+member.id).toLowerCase();
  return {key,model:label};
}
function radarView(member,now) {
  return modelRadar.view(radarIdentity(member),state.capOverrides[member.id],now);
}
function selectedAccount(member){
  const a=links.account(member);
  const test=testOverrides?.get(member.id);
  if(test&&test.version!==links.info(member)?.version)throw Error('服务连接有变动，请重新选择低成本测试模型。');
  return a;
}
function beginCall(member,account,probe) {
  const {key}=radarIdentity(member,account);
  Object.assign(probe,{key:testOverrides?null:key,model:effModel(member),effort:effEffort(member),started:Date.now()});
}
function modelOptions(member) {
  const custom=customModels(member);
  if(custom)return custom;
  if (member.kind==='kimi') return kimi.catalog;
  if (member.kind === 'dsh') return DSH_MODELS.slice();
  const list = Array.isArray(member.models) ? member.models : (member.model ? [member.model] : []);
  return list.map(v => ({ value: v, label: modelLabel(member, v) }));
}
// 临时测试只覆盖此群的下一轮，永远不进入 state.json。
let testOverrides = null;
function settingsOf(member) { return testOverrides?.get(member.id) || state.settings[links.setting(member)] || {}; }
function visibleSettings(){
  return Object.fromEntries(cfg.members.flatMap(m=>{
    const value=state.settings[links.setting(m)];
    return value?[[m.id,value]]:[];
  }));
}
function modelDefault(m) {
  const custom=customModels(m);
  if(custom)return custom[0].value;
  if(m.kind==='mcode'&&links.info(m)?.mode==='official')
    return m.models.find(x=>/Flash$/i.test(x))||m.models[0];
  return m.model || (m.kind==='dsh'?DSH_MODELS[0].value:'');
}
function finishFlow() {
  testOverrides = null;
  flowRunning = false;
  if (abortFlag && state.phase!=='stopped') {
    // A cancelled chat message has no project checkpoint to resume.
    abortFlag=false; state.halted=false; state.haltReason='';
  }
  return saveState();
}
function effModel(member) {
  const s = settingsOf(member);
  const v=String(s.model||'').trim();
  if(!v)return modelDefault(member);
  const c=links.info(member);
  if(c?.linked&&!modelOptions(member).some(o=>o.value===v))return modelDefault(member);
  return v;
}
function supportsPersistent(member, model) {
  return member.kind === 'codex' && model === 'gpt-6.3-astra';
}
function effEffort(member) {
  const s = settingsOf(member);
  const v = s.effort != null && s.effort !== '' ? s.effort : (member.effort || '');
  if (s.persistent === true && supportsPersistent(member, effModel(member))) return 'persistent';
  if (member.kind==='kimi'||links.info(member)?.linked) {
    const allowed=effortChoices(member,effModel(member));
    return allowed.includes(v)?v:(allowed[0]||'');
  }
  return String(v).trim();
}

// Suggest the cheapest published blend among the configured models.
function suggestedTestModel(m) {
  const now=new Date();
  let best='',min=Infinity;
  for (const o of modelOptions(m)) {
    const ref=radarRules.lookup(m.kind+':'+modelLabel(m,o.value).toLowerCase(),now);
    if (!ref) continue;
    const cost=radarRules.unitCny(ref);
    if (cost<min) { best=o.value; min=cost; }
  }
  return best;
}
function savedPresets() {
  return Array.isArray(state.memberPresets) ? state.memberPresets : [];
}
function presetMembers() {
  return cfg.members.filter(m => m.kind !== 'self' && m.enabled);
}
function currentPlan() {
  return presetMembers().map(m => ({
    id: m.id, kind: m.kind, model: effModel(m),
    effort: effEffort(m)==='persistent' ? (settingsOf(m).effort||m.effort||'low') : effEffort(m),
    persistent: effEffort(m) === 'persistent'
  }));
}
function changeMemberPlan(j, res) {
  const fail = (code, error) => sendJson(res, { error }, code);
  const ok = () => sendJson(res, { ok: true, action: j.action });
  if (flowRunning) return fail(409, '请等当前任务结束');
  if (j.action === 'endTest') {
    testOverrides = null;
    return ok();
  }
  if (testOverrides) return fail(409, '请先结束低成本测试');
  const members = presetMembers();
  if (j.action === 'startTest') {
    if (!members.length) return fail(400, '没有可测试的成员');
    const overrides = new Map();
    for (const m of members) {
      const model = j.models?.[m.id];
      const effort = effortChoices(m,model)[0] || '';
      if (links.info(m,true)?.issue || !model || !modelOptions(m).some(o => o.value === model)) {
        return fail(400, '请为每位成员选择可用的测试模型');
      }
      overrides.set(m.id, { model, effort, version:links.info(m)?.version });
    }
    testOverrides = overrides;
    return ok();
  }
  const name = typeof j.name === 'string' ? j.name.trim() : '';
  if (!name || name.length > 32 || /[\x00-\x1f]/.test(name)) return fail(400, '方案名称须为 1 至 32 个字符');
  const plans = savedPresets();
  const plan = plans.find(p => p.name === name);
  const before = { memberPresets: state.memberPresets, settings: state.settings };
  if (j.action === 'savePlan') {
    if (!members.length) return fail(400, '没有可保存的成员');
    if (plan || ['日常协作','低成本测试','Everyday','Low-cost test'].includes(name)) return fail(409, '这个方案名已被使用');
    state.memberPresets = plans.concat({ name, members: currentPlan() });
  } else if (!plan) return fail(404, '方案已不存在，请重新打开设置');
  else if (j.action === 'deletePlan') {
    state.memberPresets = plans.filter(p => p !== plan);
  } else if (j.action === 'applyPlan') {
    const next = { ...state.settings };
    for (const m of members) {
      const item = plan.members.find(i => i.id === m.id && i.kind === m.kind);
      if (plan.members.length !== members.length || !item ||
          !(item.model === modelDefault(m) || modelOptions(m).some(o => o.value === item.model)) ||
          !(effortChoices(m,item.model).length ? effortChoices(m,item.model).includes(item.effort)
            : item.effort==='') ||
          (item.persistent && !supportsPersistent(m, item.model))) {
        return fail(409, '成员或可用模型已变化，原设置保持不变');
      }
      next[links.setting(m)] = { model: item.model, effort: item.effort, ...(item.persistent ? {persistent:true} : {}) };
    }
    state.settings = next;
  } else return fail(400, '未知方案操作');
  if (!saveState()) {
    Object.assign(state, before);
    return fail(500, '无法保存，已保留原设置');
  }
  return ok();
}

// 统计与群聊显示使用相同的本地日界线。消息只追加，跨日时重算。
let countDay, dayCursor, daily;
function dailyCounts() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (countDay !== +today || dayCursor > messages.length) {
    countDay = +today;
    dayCursor = 0;
    daily = { total: 0, ai: 0, byMember: Object.create(null) };
  }
  const tomorrow = today.setDate(today.getDate() + 1);
  for (; dayCursor < messages.length; dayCursor++) {
    const m = messages[dayCursor], time = Date.parse(m.ts);
    if (!(time >= countDay && time < tomorrow)) continue;
    daily.total++;
    if (m.from === 'user' || m.from === 'system') continue;
    daily.ai++;
    daily.byMember[m.from] = (daily.byMember[m.from] || 0) + 1;
  }
  return daily;
}
function truncate(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }
function round2(x) { return Math.round(x * 100) / 100; }
function abortError() { const e = new Error('aborted'); e.name = 'Abort'; return e; }

function permText() {
  return state.mode === 'write'
    ? '当前权限：工作区内修改。只能在工作区 ' + state.workspace + ' 内创建或修改文件，不得改动该目录之外的任何文件。'
    : '当前权限：仅查看。只能读取和搜索文件，不得创建、修改或删除任何文件，不得运行有副作用的命令。';
}

function mdLine(m) {
  const who = m.from === 'user' ? '我' : dn(m.from);
  const to = m.to && m.to !== 'all' ? ' → ' + dn(m.to) : '';
  if (m.from === 'system') return '> #' + m.id + ' · ' + m.ts + ' · 系统：' + String(m.text).replace(/\r?\n/g, ' ') + '\n\n';
  return '### #' + m.id + ' · ' + who + to + ' · ' + m.type + ' · ' + m.ts + '\n\n' + m.text +
    (Array.isArray(m.attachments)?'\n\n附件：'+m.attachments.map(f=>'「'+f.name.replace(/[\[\]!_*~]/g,'\\$&')+'」').join('、'):'') + '\n\n';
}

function post(from, type, text, opts) {
  opts = opts || {};
  const msg = {
    id: state.nextId++, ts: new Date().toISOString(), from: String(from), type: String(type),
    to: opts.to || 'all', task: opts.task || null, text: String(text == null ? '' : text)
  };
  // 手动接入的成员按点名时的模式回复。提示只在该成员读取时拼接。
  if (typeof opts.detailedReplies === 'boolean') msg.detailedReplies = opts.detailedReplies;
  if (opts.attachments) msg.attachments=opts.attachments;
  try { fs.appendFileSync(TRANSCRIPT, JSON.stringify(msg) + '\n'); }
  catch (e) { if (opts.attachments) { state.nextId--; throw e; } }
  messages.push(msg);
  lastSeen[msg.from.toLowerCase()] = Date.now();
  try { fs.appendFileSync(MD_FILE, mdLine(msg)); } catch (e) {}
  for (let i = httpWaiters.length - 1; i >= 0; i--) {
    const w = httpWaiters[i];
    const fresh = messages.filter(m => m.id > w.since);
    if (fresh.length) { clearTimeout(w.timer); httpWaiters.splice(i, 1); w.done(fresh); }
  }
  for (let i = flowWaiters.length - 1; i >= 0; i--) {
    const w = flowWaiters[i];
    if (w.pred(msg)) { clearTimeout(w.timer); flowWaiters.splice(i, 1); w.resolve(msg); }
  }
  return msg;
}

function waitFor(pred, timeoutMs) {
  return new Promise((resolve, reject) => {
    const w = { pred, resolve, reject, timer: null };
    w.timer = setTimeout(() => {
      const i = flowWaiters.indexOf(w);
      if (i >= 0) flowWaiters.splice(i, 1);
      reject(new Error('timeout'));
    }, timeoutMs);
    flowWaiters.push(w);
  });
}

// ---------- 叫停 / 暂停 ----------
function killTree(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); }
  catch (e) { try { process.kill(pid); } catch (e2) {} }
}
function stopKimi() { for(const request of kimiRequests) request.abort(); }
function killRunning() { stopKimi(); for (const c of runningChildren) killTree(c.pid); runningChildren.clear(); }

function setHalt(reason, abort) {
  election.pause(true);
  invalidateScad(abort ? '用户叫停，已取消建模。' : '用户暂停，已取消建模。');
  if (!state.halted) {
    state.halted = true; state.haltReason = reason;
    post('system', 'halt', abort ? '【叫停】'+reason+'。正在取消当前请求。'
      : '【暂停】'+reason+'。不再启动新步骤，已发出的请求可能仍会返回。');
  }
  if (abort) {
    if (!flowRunning) testOverrides = null;
    abortFlag = true; killRunning();
    for (const resolve of resumeWaiters.splice(0)) resolve();
    for (const id of Object.keys(dshConns)) {
      const c = dshConns[id];
      if (c.prompting && c.sessionId) dshWrite(c, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: c.sessionId } });
      if (c.onAbort) c.onAbort();
    }
    while (flowWaiters.length) {
      const w = flowWaiters.pop();
      clearTimeout(w.timer);
      w.reject(abortError());
    }
  }
  if (abort) cfg.members.forEach(m => setStatus(m.id, 'idle', '已叫停'));
  saveState();
}
function clearHalt() {
  abortFlag = false; state.halted = false; state.haltReason = '';
  election.pause(false);
  post('system', 'resume', '【恢复】继续。');
  cfg.members.filter(m=>memberStatus[m.id]?.note==='已叫停').forEach(m=>setStatus(m.id,'idle',''));
  const ws = resumeWaiters; resumeWaiters = [];
  ws.forEach(r => r());
  saveState();
}
async function checkHalt() {
  while (state.halted) {
    if (abortFlag) throw abortError();
    await new Promise(r => resumeWaiters.push(r));
  }
  if (abortFlag) throw abortError();
}

// ---------- 调用 GPT（codex exec） ----------
function parseCodexOutput(out) {
  const replies = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && typeof ev.item.text === 'string') replies.push(ev.item.text);
      else if (ev.type === 'agent_message' && typeof ev.text === 'string') replies.push(ev.text);
    } catch (e) {}
  }
  if (replies.length) return replies[replies.length - 1].trim();
  const i = out.lastIndexOf('\ncodex\n');
  if (i >= 0) {
    let tail = out.slice(i + 7);
    const j = tail.indexOf('\ntokens used');
    if (j >= 0) tail = tail.slice(0, j);
    return tail.trim();
  }
  throw new Error('ChatGPT 输出格式无法解析（可能是 codex 升级了输出格式）：' + out.trim().slice(-200));
}

function runCodex(member, prompt, account, isolated, files) {
  return new Promise((resolve, reject) => {
    const cwd=isolated || state.workspace;
    const sid = !isolated && state.sessions[member.id];
    const sandbox = !isolated && state.mode === 'write' ? 'workspace-write' : 'read-only';
    const model = effModel(member);
    const persistent = effEffort(member) === 'persistent';
    const effort = effEffort(member);
    const args = sid
      ? ['exec', 'resume', sid, '--skip-git-repo-check', '--json']
      : ['exec', '--skip-git-repo-check', '--color', 'never', '--json', '-s', sandbox, '-C', cwd];
    if (isolated) args.push('--ephemeral','--no-read-memories','--no-subagents','--web-search','disabled',
      '-c','features.shell_tool=false','-c','features.multi_agent=false','-c','features.multi_agent_v2=false',
      '-c','features.apps=false','-c','project_doc_max_bytes=0','-c','mcp_servers={}');
    if (model) args.push('-m', model);
    if(effort)args.push('-c','model_reasoning_effort='+JSON.stringify(effort));
    args.push('-c','approval_policy="never"');
    args.push('--ignore-user-config','-c','shell_environment_policy.exclude=["MACS_GPT_API_KEY"]',
      '-c','analytics.enabled=false','-c','check_for_update_on_startup=false');
    if (sid) args.push('-c', 'sandbox_mode="' + sandbox + '"');
    for (const f of chatFiles.nativeFiles(files,'codex')) args.push('--image',f.file);
    const env=applyProvider(args,account,managed.childEnv(isolated||managed.home(DATA_DIR,account),'codex'));
    args.push('-');
    let child;
    try {
      child = spawn(account.entry, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return reject(e); }
    runningChildren.add(child);
    let out = '', err = '', timedOut = false, threadId = null;
    // 持续模式交由 Codex 自身结束，用户仍可通过 /stop 终止进程树。
    const timer = persistent ? null : setTimeout(() => { timedOut = true; killTree(child.pid); }, cfg.limits.codexTimeoutSec * 1000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
    child.on('error', e => { clearTimeout(timer); runningChildren.delete(child); reject(e); });
    child.on('close', code => {
      clearTimeout(timer); runningChildren.delete(child);
      if (abortFlag) return reject(abortError());
      if (timedOut) return reject(new Error('超时（' + cfg.limits.codexTimeoutSec + ' 秒）'));
      let failed = code !== 0, completed = false, problem = '';
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id;
          if (ev.type === 'turn.failed') failed = true;
          if (ev.type === 'turn.completed') completed = true;
          if (ev.type === 'turn.failed' || ev.type === 'error') problem = ev.error?.message || ev.message || 'error';
        } catch {}
      }
      if (failed || (problem && !completed)) {
        const details = problem + ' ' + err;
        const hint = /401|403|unauthorized|invalid.api.key/i.test(details) ? '请检查 ChatGPT 密钥与模型授权'
          : /429|quota|rate.limit/i.test(details) ? '请检查 ChatGPT 额度或限流'
          : /effort|persistent|reasoning/i.test(details) ? '请检查服务商是否支持当前思考强度'
          : '请检查 Codex、模型和网络连接';
        return reject(new Error('请求失败（' + model + ' · ' + effEffort(member) + '），' + hint));
      }
      try {
        const text = parseCodexOutput(out);
        if (!text) throw new Error();
        if (!isolated && threadId) state.sessions[member.id] = threadId;
        resolve(account ? text.split(account.key).join('[已隐藏]') : text);
      } catch { reject(new Error('Codex 未返回可用的回复，请检查模型与服务配置')); }
    });
  });
}

function fmtMsg(m) {
  return '#' + m.id + ' [' + (m.from === 'user' ? '你' : m.from) + (m.to && m.to !== 'all' ? '→' + m.to : '') + '] ' + truncate(m.text, cfg.limits.historyCharLimit) +
    (m.attachments?.length?' [附件 × '+m.attachments.length+']':'');
}
function historyText() {
  return messages.slice(-cfg.limits.historyLimit).map(fmtMsg).join('\n');
}

function replyGuidance(detailed) {
  const style = detailed
    ? '详细回复。先给结论，再结合本群上下文和当前问题，用专业、清晰的语言展开解释。根据需要给出依据、步骤、例子和注意事项，区分事实与推测，不重复凑字。'
    : '简洁回复。直接给答案，能用一个词或一句短句说清就到此为止。确需更多信息时只列最少的要点。省去寒暄、复述、铺垫、附加建议和结尾追问。';
  return '【仅限本次群聊发言】' + style + '遵守用户明确要求的内容和格式，保留必要风险提示，代码、文件和交付物须完整。';
}
function buildPrompt(member, instruction, detailedReplies) {
  const lines = [
    '你是一个多 AI 协作群聊的成员，名字叫「' + dn(member.id) + '」。',
    state.project ? '项目目标：' + state.project.goal : '（当前没有进行中的项目）',
    '当前阶段：' + phaseLabel(),
    permText(),
    ''
  ];
  const seen = state.seen[member.id] || 0;
  if (state.sessions[member.id] && seen) {
    const fresh = messages.filter(m => m.id > seen);
    lines.push('【你上次发言之后，群里新增的消息】');
    lines.push(fresh.length ? fresh.map(fmtMsg).join('\n') : '（没有新增消息）');
  } else {
    lines.push('【群聊记录（最近）】');
    lines.push(historyText());
  }
  lines.push('', '【现在请你做的】', instruction, '');
  if (typeof detailedReplies === 'boolean') lines.push(replyGuidance(detailedReplies));
  lines.push('只输出你要发到群里的话本身，不要加「' + dn(member.id) + '：」这样的前缀，不要写标题。');
  return lines.join('\n');
}

function lastJson(text) {
  if (!text) return null;
  // 优先解析代码块里的 JSON，避免把正文里的花括号当成结果
  const fences = text.match(/```(?:json)?\s*[\s\S]*?```/gi);
  if (fences) {
    for (let k = fences.length - 1; k >= 0; k--) {
      const body = fences[k].replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
      const m = body.match(/\{[\s\S]*\}/);
      if (m) { try { return JSON.parse(m[0]); } catch (e) {} }
    }
  }
  const end = text.lastIndexOf('}');
  if (end < 0) return null;
  let i = text.lastIndexOf('{', end);
  while (i >= 0) {
    try { return JSON.parse(text.slice(i, end + 1)); } catch (e) {}
    if (i === 0) break;
    i = text.lastIndexOf('{', i - 1);
  }
  return null;
}

function isPresent(member) {
  if(member.kind!=='self')return !links.info(member,true)?.issue;
  const t = lastSeen[member.id.toLowerCase()];
  return !!t && Date.now() - t <= cfg.limits.presenceWindowSec * 1000;
}

const checkedVersions=new Map();
function checkConnections(members){
  const missing=[];
  for(const m of members){
    if(m.kind==='self')continue;
    const current=links.info(m,true);
    if(!current?.linked || current.issue){missing.push(dn(m.id));continue;}
    if(checkedVersions.get(m.kind)!==current.version){
      try{selectedAccount(m);checkedVersions.set(m.kind,current.version);}
      catch{missing.push(dn(m.id));}
    }
  }
  if(!missing.length)return true;
  post('system','error','请在「设置 → 服务连接」中检查 '+missing.join('、')+' 的接入状态。本次未调用 AI。');
  return false;
}
function markAbsent(member) {
  const p = state.performance[member.id] || (state.performance[member.id] = { pass: 0, reject: 0, absent: 0, firstPass: 0, tasks: 0 });
  p.absent++; saveState();
}

// ---------- 调用 DSH（ACP 常驻连接：一个项目一个会话） ----------
const dshConns={};

function oneLine(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

// 把 DSH 的 stderr / 退出码拼进错误消息，避免“它悄悄坏了”查不到原因
function dshError(c, e) {
  if (e && e.name === 'Abort') return e;
  const msg = String((e && e.message) || e);
  if (c && c.custom) return providerError('DeepSeek', msg + ' ' + c.stderrTail);
  const tail = oneLine(c && c.stderrTail || '');
  let extra = '';
  if (tail) extra = '；DSH 输出：' + tail.slice(-500);
  else if (c && c.dead) extra = '；DSH 进程已退出' + (c.exitCode === null || c.exitCode === undefined ? '' : '（退出码 ' + c.exitCode + '）');
  const err = new Error(msg + extra);
  if (e && e.name) err.name = e.name;
  return err;
}

function dshWrite(c, obj) {
  try { c.child.stdin.write(JSON.stringify(obj) + '\n'); } catch (e) {}
}
function dshRpc(c, method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = c.nextId++;
    const timer = setTimeout(() => { c.pending.delete(id); reject(new Error(method + ' 超时')); }, timeoutMs);
    c.pending.set(id, {
      resolve: v => { clearTimeout(timer); resolve(v); },
      reject: e => { clearTimeout(timer); reject(e); }
    });
    dshWrite(c, { jsonrpc: '2.0', id, method, params });
  });
}
function onDshLine(c, line) {
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (msg.id !== undefined && msg.method) {
    if (msg.method === 'session/request_permission') {
      const opts = (msg.params && msg.params.options) || [];
      const pick = !c.isolated && state.mode === 'write'
        ? (opts.find(o => o.kind === 'allow_once') || opts[0])
        : (opts.find(o => o.kind === 'reject_once') || opts.find(o => o.kind === 'reject_always'));
      dshWrite(c, { jsonrpc: '2.0', id: msg.id, result: pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } } });
    } else {
      dshWrite(c, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
    }
    return;
  }
  if (msg.id !== undefined) {
    const p = c.pending.get(msg.id);
    if (!p) return;
    c.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(String(msg.error.message || 'error').slice(0, 200)));
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'session/update') {
    const u = msg.params && msg.params.update;
    if (!u) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content && typeof u.content.text === 'string') c.text += u.content.text;
    else if (!c.isolated && c.member && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update')) {
      // DSH 的“正在读文件/跑命令”会以 tool_call 事件过来，顺手显示成“工作中”
      const title = oneLine(u.title || u.kind || (u.toolCall && (u.toolCall.title || u.toolCall.kind)) || '');
      if (title) setStatus(c.member, 'working', truncate(c.redact(title), 40));
    }
  }
}
function getDshConn(member, account, isolated) {
  const cwd=isolated || state.workspace, mode=isolated?'read':state.mode;
  const connId=isolated || member.id;
  let c = dshConns[connId];
  const version = account?.version || 'default';
  if (c && !c.dead && c.version === version && c.mode === mode) return c;
  if (c) closeDshConn(connId);
  const d={node:process.execPath,bin:account.entry};
  const args = [d.bin, '--profile', 'acp'];
  const original=path.join(ROOT,'dsh-acp-patch.yml');
  const {env,patch}=managed.dshLaunch(isolated||managed.home(DATA_DIR,account),account,original,mode);
  if(fs.existsSync(patch))args.push('--patch',patch);
  const child = spawn(d.node, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
  c = dshConns[connId] = { isolated, child, version, custom: !!account, redact: text => redact(text, account), member: member.id, buf: '', stderrTail: '', exitCode: null, nextId: 1, pending: new Map(), sessionId: null, text: '', dead: false, prompting: false, inflight: null, onAbort: null, ready: null, mode: mode };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', x => {
    c.buf += x;
    let i;
    while ((i = c.buf.indexOf('\n')) >= 0) {
      const line = c.buf.slice(0, i).trim();
      c.buf = c.buf.slice(i + 1);
      if (line) onDshLine(c, line);
    }
  });
  child.stderr.on('data', x => {
    // 留最后 4KB 用来解释失败原因，不再直接丢掉
    c.stderrTail = (c.stderrTail + String(x)).slice(-4000);
  });
  child.stdin.on('error', () => {});
  child.on('error', () => {
    c.dead = true;
    for (const p of c.pending.values()) p.reject(new Error('DSH 进程启动失败'));
    c.pending.clear();
  });
  child.on('close', code => {
    c.dead = true;
    c.exitCode = code;
    for (const p of c.pending.values()) p.reject(new Error('DSH 连接断开'));
    c.pending.clear();
  });
  c.ready = (async () => {
    const hello=await dshRpc(c, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60000);
    c.canSeeImages=hello?.agentCapabilities?.promptCapabilities?.image===true;
    const sid = !isolated && state.sessions[member.id];
    if (sid && state.sessionModes[member.id] === state.mode) {
      try { await dshRpc(c, 'session/resume', { sessionId: sid, cwd, mcpServers: [] }, 60000); }
      catch (e) { throw new Error('会话 ' + String(sid).slice(0, 8) + ' 续不上：' + e.message); }
      c.sessionId = sid;
    } else {
      // 会话的模式和当前权限不一致：按当前权限新建会话，聊天记录会重新带上
      const ns = await dshRpc(c, 'session/new', { cwd, mcpServers: [] }, 60000);
      c.sessionId = ns.sessionId;
      if (!isolated) state.seen[member.id] = 0;
    }
  })();
  return c;
}

async function runDsh(member, prompt, account, isolated, files, probe) {
  const c = getDshConn(member, account, isolated);
  try { await c.ready; }
  catch (e) { try { c.child.kill(); } catch (e2) {} delete dshConns[isolated || member.id]; throw dshError(c, e); }
  if (c.inflight) { try { await c.inflight; } catch (e) {} c.inflight = null; }
  // 每次发言前按当前设置更新模型和思考强度（纯本地 RPC，不花 token）
  const modelVal = probe?.model ?? effModel(member);
  if (modelVal) {
    try {
      const set=await dshRpc(c, 'session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: modelVal }, 20000);
      if(!set?.configOptions?.some(o=>o.id==='model'&&o.currentValue===modelVal))throw Error();
    } catch (e) {
      throw new Error('DSH 未接受所选模型，本次未发送。');
    }
  }
  const effortVal = probe?.effort ?? effEffort(member);
  if(effortVal)try {
    const set=await dshRpc(c, 'session/set_config_option', { sessionId: c.sessionId, configId: 'reasoning_effort', value: effortVal }, 20000);
    if(!set?.configOptions?.some(o=>o.id==='reasoning_effort'&&o.currentValue===effortVal))throw Error();
  } catch (e) {
    throw new Error('DSH 未接受所选思考强度，本次未发送。');
  }
  if (abortFlag) throw abortError();
  c.text = '';
  c.prompting = true;
  const p = dshRpc(c, 'session/prompt', { sessionId: c.sessionId, prompt: chatFiles.dshBlocks(prompt,files,c.canSeeImages) }, cfg.limits.dshTimeoutSec * 1000);
  c.inflight = p;
  p.catch(() => {});
  const aborted = new Promise((_, rej) => { c.onAbort = () => rej(abortError()); });
  try {
    const res = await Promise.race([p, aborted]);
    if (abortFlag) throw abortError();
    const text = c.text.trim();
    if (!text) throw new Error('没有拿到回复（' + (res && res.stopReason) + '）');
    if (!isolated) {
      state.sessions[member.id] = c.sessionId;
      state.sessionModes[member.id] = state.mode;
    }
    return c.redact(text);
  } catch (e) {
    if (!abortFlag) dshWrite(c, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: c.sessionId } });
    if (c.dead) delete dshConns[isolated || member.id];
    throw dshError(c, e);
  } finally {
    c.prompting = false;
    c.onAbort = null;
  }
}

function closeDshConn(id) {
  const c = dshConns[id];
  if (!c) return;
  if (c.sessionId && !c.dead) dshWrite(c, { jsonrpc: '2.0', id: c.nextId++, method: 'session/close', params: { sessionId: c.sessionId } });
  try { c.child.kill(); } catch (e) {}
  delete dshConns[id];
}

function closeMemberSession(member) {
  if (member.kind==='kimi') {
    stopKimi(); delete state.kimiOwner; delete state.sessionModes[member.id];
  }
  delete state.sessions[member.id]; delete state.seen[member.id];
  closeDshConn(member.id);
  saveState();
}

function closeAllSessions() {
  stopKimi(); delete state.kimiOwner;
  for (const id of Object.keys(dshConns)) closeDshConn(id);
}

// Kimi CLI approvals are single-use, scoped to one group, and never written to its history.
let pendingKimi=null;
function approveKimi(request,signal,account) {
  signal.throwIfAborted();
  if(!request||typeof request!=='object'||pendingKimi||state.mode!=='write')return false;
  const detail=redact([request.tool_name,request.action,request.approval_detail,request.tool_input_display].filter(Boolean)
    .map(x=>typeof x==='string'?x:JSON.stringify(x,null,2)).join('\n'),account);
  if(!detail.trim()||detail.length>24000)return false;
  const view={id:require('node:crypto').randomUUID(),detail};
  return new Promise(resolve=>{
    const abort=()=>finish(false);
    const finish=granted=>{
      if(pendingKimi?.view!==view)return;
      pendingKimi=null;
      signal.removeEventListener('abort',abort);
      resolve(granted&&state.mode==='write'&&!signal.aborted);
    };
    pendingKimi={view,finish};
    signal.addEventListener('abort',abort,{once:true});
  });
}
async function answerKimi(req,res) {
  if(req.headers['x-macs-tools']!=='1'||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))
    return sendJson(res,{error:'请从 MACS 确认。'},403);
  let j;
  try{j=JSON.parse(await readBody(req,1024));}catch{}
  if(!pendingKimi||j?.id!==pendingKimi.view.id||typeof j.allow!=='boolean')
    return sendJson(res,{error:'请求已失效。'},409);
  pendingKimi.finish(j.allow);
  return sendJson(res,{ok:true});
}

async function runKimi(member,prompt,account,isolated,files) {
  const controller=new AbortController();
  const mode=isolated?'read':state.mode;
  const root=isolated||state.workspace;
  const previous=memberStatus[member.id] || {s:'idle', note:''};
  kimiRequests.add(controller);
  const model=effModel(member),effort=effEffort(member);
  let cli;
  try {
      try{cli=await require('./kimi-cli').launch(account.entry,isolated||managed.home(DATA_DIR,account),providerDir,account,controller.signal);}
      catch{throw new Error('Kimi Code CLI 启动失败，请在服务连接里重新检查客户端。');}
    const reply=await kimi.run({
      root,mode,isolated:!!isolated,projectReply:!!isolated && files!==undefined,model,effort,cli,
      onApproval:async(request,signal,routine)=>{
        if (!cli || isolated || mode!=='write' || state.mode!=='write' || state.workspace!==root ||
            abortFlag || signal.aborted || pendingKimi) return false;
        if (routine && !state.halted) return true;
        setStatus(member.id,previous.s,'请在 MACS 中确认操作');
        try {
          const accepted=await approveKimi(request,signal,account);
          return accepted && state.workspace===root && !state.halted && !abortFlag;
        } finally {
          if (!signal.aborted && !state.halted) setStatus(member.id,previous.s,previous.note);
        }
      },
      title:state.title,files,prompt,signal:controller.signal,timeoutMs:(cfg.limits.kimiTimeoutSec||300)*1000,
      session:!isolated && {id:state.sessions[member.id],owner:state.kimiOwner},
      remember:binding=>{
        if (abortFlag || controller.signal.aborted) throw abortError();
        state.sessions[member.id]=binding.id;
        state.kimiOwner=binding.owner;
        state.sessionModes[member.id]=mode;
        saveState();
      },
    });
    if(abortFlag || controller.signal.aborted)throw abortError();
    return redact(reply,account);
  } finally { kimiRequests.delete(controller); await cli?.close(); }
}

// ---------- 调用 MiniMax Code（mcode exec，可续会话） ----------
function runMcode(member, prompt, account, isolated, files) {
  return new Promise((resolve, reject) => {
    const d={cli:account.entry};
    const cwd=isolated || state.workspace;
    const sid = !isolated && state.sessions[member.id];
    const args = ['exec', '--cwd', cwd, '--output-format', 'json',
      '--permission', !isolated && state.mode === 'write' ? 'full' : 'smart',
      '--timeout', cfg.limits.mcodeTimeoutSec + 's', '--input', '-'];
    if (sid) args.push('--session', sid);
    if (isolated) args.push('--max-steps','1','--advisor','off','--mode','lightweight','--no-ptc');
    const preferred=effModel(member)||member.models[0];
    const {model,env}=managed.mcodeLaunch(isolated||managed.home(DATA_DIR,account),preferred,account);
    const effortV = effEffort(member);
    if (model) args.push('--model', model);
    if (effortV) args.push('--effort', effortV);
    for (const f of chatFiles.nativeFiles(files,'mcode')) args.push('--file',f.file);
    let child;
    try {
      child = spawn(process.execPath, [d.cli].concat(args), { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return reject(e); }
    runningChildren.add(child);
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, (cfg.limits.mcodeTimeoutSec + 30) * 1000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', x => { out += x; });
    child.stderr.on('data', x => { err += x; });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
    child.on('error', e => { clearTimeout(timer); runningChildren.delete(child); reject(e); });
    child.on('close', () => {
      clearTimeout(timer); runningChildren.delete(child);
      if (abortFlag) return reject(abortError());
      if (timedOut) return reject(new Error('超时（' + cfg.limits.mcodeTimeoutSec + ' 秒）'));
      let j = null;
      try { j = JSON.parse(out.trim().split(/\r?\n/).filter(Boolean).pop() || ''); } catch (e) {}
      if (account && (!j || j.status !== 'succeeded'))
        return reject(providerError('MiniMax', String(j?.error?.message || j?.error?.code || '') + ' ' + err));
      if (!j) {
        const last = err.trim().split(/\r?\n/).filter(Boolean).pop() || '没有拿到回复';
        return reject(new Error(last.slice(0, 200)));
      }
      if (j.status !== 'succeeded') return reject(new Error(String((j.error && (j.error.message || j.error.code)) || j.status).slice(0, 200)));
      const text = String(j.output || '').trim();
      if (!text) return reject(new Error('没有拿到回复'));
      if (!isolated && j.sessionId) state.sessions[member.id] = j.sessionId;
      resolve(redact(text, account));
    });
  });
}

// ---------- 问某个成员一次 ----------
function recordMetric(id, ms, ok, timeout, probe) {
  // Preserve historical member totals for old reports. The radar reads only
  // attributed requests, including failed calls, excluding queue time and tests.
  if (probe?.key) modelRadar.record(probe.key,Date.now()-probe.started,ok,timeout);
  const m = state.metrics[id] || (state.metrics[id] = { calls: 0, ok: 0, fail: 0, timeout: 0, totalMs: 0 });
  m.calls++;
  m.totalMs += Math.max(0, ms);
  if (ok) m.ok++;
  else { m.fail++; if (timeout) m.timeout++; }
  saveState();
}

async function ask(member, instruction, opts) {
  let capture;
  try { capture = startDeliveryCapture(member, opts || {}); }
  catch { post('system', 'error', '暂时无法读取交付目录，请检查工作区。'); }
  let reply;
  try {
    reply = await askMember(member, instruction, opts);
    return reply;
  } finally {
    try { finishDeliveryCapture(capture, reply); }
    catch { post('system', 'error', '未能记录本次交付的作者和说明，请检查工作区。'); }
  }
}
async function askMember(member, instruction, opts) {
  opts = opts || {};
  // 排队或暂停之前锁定本次发言。投票、分工、交付和验收保留各自的输出协议。
  if ((opts.type || 'say') === 'say') opts = { ...opts, detailedReplies: opts.detailedReplies ?? state.detailedReplies };
  await checkHalt();
  if (testOverrides && member.kind !== 'self' && !testOverrides.has(member.id)) {
    post('system','error',dn(member.id)+' 没有启用测试模型，已跳过。');
    return null;
  }
  const started = Date.now();
  const mention = (opts.noMention && member.kind !== 'self') ? null : post('system', 'mention', opts.mention || ('【' + phaseLabel() + '】@' + dn(member.id) + ' ' + instruction), {
    to: member.id, detailedReplies: member.kind === 'self' ? opts.detailedReplies : undefined
  });
  setStatus(member.id, opts.status || 'thinking', whatOf(opts));
  if (member.kind !== 'self') {
    let text = null;
    let toolContext=null, inputThrough=0;
    const probe=opts.radarProbe || {};
    try {
      text = await withMember(member.id, () => {
        if (abortFlag) throw abortError();
        // 在成员串行队列中取快照。切换不打断正在执行的请求，下次发言只重建该成员的会话。
        const account = selectedAccount(member);
        const version = account?.version || 'default';
        const field = { codex: 'gptKeyVersion', dsh: 'deepseekKeyVersion', mcode: 'minimaxKeyVersion', kimi:'kimiKeyVersion' }[member.kind];
        if (field && (state[field] || 'default') !== version) {
          closeDshConn(member.id);
          delete state.sessions[member.id]; delete state.seen[member.id]; delete state.sessionModes[member.id];
          if(member.kind==='kimi')delete state.kimiOwner;
          state[field] = version;
          saveState();
        }
        if (member.kind==='kimi' && state.sessions[member.id] && state.sessionModes[member.id]!==state.mode)
          closeMemberSession(member);
        toolContext=scadContext();
        const instructions=scadInstructions(toolContext,opts) || (state.openscad.enabled ?
          '当前请求不允许调用 OpenSCAD。不要通过终端、脚本或接口自行执行它。' : '');
        const project=state.phase==='execute'?state.project:null;
        const seen=state.sessions[member.id] ? state.seen[member.id]||0 : 0;
        const inputIds=[].concat(project?.attachmentMessage||[]).filter(id=>id>seen);
        for(const f of project?.extraFiles||[]) if(f.id>seen && f.to.includes(member.id)) inputIds.push(f.id);
        const files=chatFiles.sources(DATA_DIR,messages,opts.attachmentMessage || inputIds);
        inputThrough=state.nextId-1;
        const prompt = buildPrompt(member, instruction, opts.detailedReplies)+(instructions?'\n'+instructions:'')+chatFiles.describe(files);
        beginCall(member,account,probe);
        if (member.kind === 'dsh') return runDsh(member, prompt, account, undefined, files, probe);
        if (member.kind === 'kimi') return runKimi(member,prompt,account,undefined,files);
        if (member.kind === 'mcode') return runMcode(member, prompt, account, undefined, files);
        return runCodex(member, prompt, account, undefined, files);
      });
    } catch (e) {
      if (e.name === 'Abort' || abortFlag) throw abortError();
      recordMetric(member.id, Date.now() - started, false, /timed? ?out|超时/i.test(String(e.message || '')), probe);
      const had = !!state.sessions[member.id];
      post('system', 'error', dn(member.id) + ' 调用失败：' + e.message + (had ? '。没有新开会话，会话编号保留；要重开请发 /newsession ' + dn(member.id) : ''));
      setStatus(member.id, 'idle', '调用失败');
      markAbsent(member);
      return null;
    }
    if (abortFlag) throw abortError();
    recordMetric(member.id, Date.now() - started, !!String(text||'').trim(), false, probe);
    // A concurrent user message or teammate's delivery was not in this request.
    if (state.sessions[member.id]) state.seen[member.id]=inputThrough;
    text=await maybeRunScad(text,toolContext,member,opts);
    if (text===null) { setStatus(member.id,'idle','未生成模型'); return null; }
    setStatus(member.id, 'idle', '');
    if (!opts.noPost) {
      const msg=post(member.id,opts.type||'say',text,{task:opts.task||null});
      if(msg.id===inputThrough+1) state.seen[member.id]=msg.id;
    }
    return text;
  }
  if (!isPresent(member)) {
    post('system', 'system', dn(member.id) + ' 现在不在群里，已跳过；它上线后会在群里看到这条点名。');
    setStatus(member.id, 'idle', '');
    return null;
  }
  try {
    const reply = await waitFor(m => m.from.toLowerCase() === member.id.toLowerCase() && m.id > mention.id, cfg.limits.selfTimeoutSec * 1000);
    recordMetric(member.id, Date.now() - started, true, false);
    state.seen[member.id] = mention.id;
    setStatus(member.id, 'idle', '');
    return reply.text;
  } catch (e) {
    if (abortFlag) throw abortError();
    if (state.halted) { await checkHalt(); return ask(member, instruction, opts); }
    recordMetric(member.id, Date.now() - started, false, true);
    post('system', 'system', dn(member.id) + ' 超时未回复，记一次缺席。');
    setStatus(member.id, 'idle', '未回复');
    markAbsent(member);
    return null;
  }
}

// 并行调用时隔离单个成员的失败：一个失败不影响其他成员
async function settleAll(promises) {
  const results = await Promise.allSettled(promises);
  for (const r of results) {
    if (r.status === 'rejected' && r.reason && r.reason.name !== 'Abort') {
      post('system', 'error', '成员调用异常：' + String(r.reason.message || r.reason).slice(0, 200));
    }
  }
  if (abortFlag) throw abortError();
  return results;
}

// ---------- 项目选举：独立的单轮会话，不经过群聊、交付或工具调用路径 ----------
const electionAliases=()=>knownMembers.flatMap(m=>[m.id,m.name,dn(m.id),...memberMentionNames(m),effModel(m),modelLabel(m,effModel(m))])
    .concat(['ChatGPT','DeepSeek','MiniMax','OpenAI','Codex','MCode','深度求索','稀宇科技','GPT','DSH','Moonshot','月之暗面','Kimi Code','Kimi',...kimi.catalog.flatMap(m=>[m.value,m.label])]);
const election = require('./election-flow').createElection({
  state, members:activeMembers, present:isPresent, save:saveState, checkHalt,
  testing:()=>!!testOverrides,
  displayName:dn, announce:msg=>post('system','system',msg),
  aliases:electionAliases,
  profiles:()=>{
    const now=new Date();
    return activeMembers().map(m=>electionRules.measures(m,radarView(m,now)));
  },
  request:privateRequest
});

async function privateRequest(member,prompt,review) {
  const note=review?'匿名评审':'独立提案';
  return withMember(member.id,async()=>{
    await checkHalt();
    if(testOverrides && !testOverrides.has(member.id)) return null;
    const started=Date.now(),probe={};
    setStatus(member.id,'thinking',note);
    let dir;
    try {
      const account=selectedAccount(member);
      dir=fs.mkdtempSync(path.join(os.tmpdir(),'macs-vote-'));
      const invoke={codex:runCodex,dsh:runDsh,mcode:runMcode,kimi:runKimi}[member.kind];
      if (state.project?.attachmentMessage) {
        const material=chatFiles.describe(chatFiles.sources(DATA_DIR,messages,state.project.attachmentMessage),true);
        const pos=prompt.lastIndexOf('\n')+1;
        const ballot=JSON.parse(prompt.slice(pos));
        ballot.附件摘录=electionRules.clean(material,electionAliases());
        prompt=prompt.slice(0,pos)+JSON.stringify(ballot);
      }
      beginCall(member,account,probe);
      const reply=await invoke(member,prompt,account,dir,undefined,probe);
      if(abortFlag) throw abortError();
      const value=lastJson(reply);
      recordMetric(member.id,Date.now()-started,!!value,false,probe);
      setStatus(member.id,'idle',value?'已提交，等待本轮结束':'未收到有效结果');
      return value;
    } catch(e) {
      if(abortFlag || e.name==='Abort') throw abortError();
      recordMetric(member.id,Date.now()-started,false,/timed? ?out|超时/i.test(e.message||''),probe);
      setStatus(member.id,'idle',note+'未完成');
      return null; // No raw provider output, partial ballots or errors in the chat.
    } finally {
      closeIsolated(dir);
    }
  });
}

function closeIsolated(dir) {
  if(!dir)return;
  closeDshConn(dir);
  const resolved=path.resolve(dir);
  if(path.dirname(resolved)===path.resolve(os.tmpdir()) && /^macs-(vote|ask)-[a-zA-Z0-9]{6}$/.test(path.basename(resolved))) {
    fs.rm(resolved,{recursive:true,force:true,maxRetries:4,retryDelay:150},()=>{});
  }
}

async function electionApi(req,res) {
  if(req.headers['x-macs-tools']!=='1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) {
    return sendJson(res,{error:'请从 MACS 操作选举。'},403);
  }
  let j;
  try { j=JSON.parse(await readBody(req,32768)); } catch {}
  if(!j || typeof j.action!=='string') return sendJson(res,{error:'无效的选举请求。'},400);
  if(j.action==='reviewNotes') {
    // server.js already checks the origin and group. Restrict this extra view
    // to same-origin browser requests, never member commands or polling.
    const port=Number(process.env.PORT)||8787;
    if(req.headers['sec-fetch-site']!=='same-origin' ||
       !['http://127.0.0.1:'+port,'http://localhost:'+port].includes(req.headers.origin))
      return sendJson(res,{error:'请在 MACS 中查看评分依据。'},403);
    const detail=election.reviewNotes(j);
    return sendJson(res,detail,detail.code||200);
  }
  const value=election.act(j);
  return sendJson(res,value,value.code||200);
}

async function runBreakdown() {
  const leader = memberById(state.leader);
  const ids = activeMembers().map(m => m.id);
  const instr = election.selected() + '\n你是本项目领导。可独立完成，也可按需邀请成员（候选：' + ids.join('、') +
    '）。拆成 1 至 6 个可验收任务。不同成员默认同时开工，同一成员一次做一项。尽量让每位受邀成员首轮就能实际动手，分别负责不同文件。'+
    '能独立交付的任务写 after:[]，把交叉核对留给合并步骤。after 只列定稿前必须通过验收的直接输入 ID，禁止循环或仅为排序而串联任务。'+
    '若仅定稿需等上游，prepare 写一句现在就能独立完成的实质工作（如写分节初稿、整理素材），MACS 会并行启动一次。完全依赖输入的合版、验收等写 prepare:false。'+
    '只输出 JSON：{"tasks":[{"id":"T1","title":"...","assignee":"成员id","deliverable":"...","criteria":"...","after":[],"prepare":false}]}';
  let tasks = null;
  for (let attempt = 0; attempt < 2 && !tasks; attempt++) {
    const t = await ask(leader, attempt === 0 ? instr : instr+' 请修正上次无效的 JSON 或循环依赖。', { type: 'assign', noPost:true, noMention:true });
    const j = t ? lastJson(t) : null;
    if (j && Array.isArray(j.tasks) && j.tasks.length) tasks = electionRules.taskOrder(j.tasks);
  }
  if (!tasks) {
    tasks = [{ id: 'T1', title: state.project.goal, assignee: leader.id, deliverable: '按项目目标和已选方案完成实际交付', criteria: '符合目标、完整且可验证' }];
    post('system', 'system', '领导未给出有效的任务拆分，先按单个任务处理。');
  }
  const reassigned = [];
  state.tasks = tasks.slice(0, 6).map((x, i) => {
    const assignee = memberById(x.assignee)?.id;
    let who = ids.includes(assignee) ? assignee : leader.id;
    if (who !== leader.id && !isPresent(memberById(who))) { reassigned.push(who); who = leader.id; }
    return {
    id: String(x.id || 'T' + (i + 1)), title: String(x.title || ''),
    assignee: who,
    deliverable: String(x.deliverable || ''), criteria: String(x.criteria || ''), status: 'assigned',
    after: Array.isArray(x.after) ? [...new Set(x.after.map(String))] : [],
    ...(x.prepare===false?{prepare:false}:typeof x.prepare==='string'&&x.prepare.trim()?{prepare:truncate(x.prepare.trim(),500)}:{})
    };
  });
  if (reassigned.length) post('system', 'system', [...new Set(reassigned)].map(dn).join('、') + ' 不在群里，相关任务先交给领导 ' + dn(leader.id) + '。');
  for (const t of state.tasks) {
    const timing=t.after.length?(preparationFor(t)?'先并行准备，待 '+t.after.join('、')+' 通过后定稿。':'等待 '+t.after.join('、')+' 通过后开始。'):'';
    post(leader.id, 'assign', '【派活】' + t.id + '「' + t.title + '」→ ' + dn(t.assignee) + '。'+timing+'交付物：' + t.deliverable + '。验收标准：' + t.criteria + '。', { to: t.assignee, task: t.id });
  }
  saveState();
}

async function reviewTask(task, assignee, reviewer, delivery) {
  let vetoRedo = 0, formatRetry = 0;
  while (true) {
    const t = await ask(reviewer, '请验收任务 ' + task.id + '「' + task.title + '」。' + dn(assignee.id) + ' 的交付内容如下：\n"""\n' + String(delivery).slice(0, 6000) + '\n"""\n验收标准：' + task.criteria + '。在回复最后一行输出 JSON：{"verdict":"pass 或 reject","reason":"..."}', { type: 'review', noMention:true, noPost:true, task: task.id, status: 'working' });
    if (t === null) {
      post('system', 'system', '验收人 ' + dn(reviewer.id) + ' 缺席，任务 ' + task.id + ' 按“未通过”处理（不是默认通过）。可以 /reassign ' + task.id + ' 成员 换人，或 /continue 再试。');
      return { verdict: 'reject', reason: '验收人缺席' };
    }
    const j = lastJson(t);
    if (!(j && (j.verdict === 'pass' || j.verdict === 'reject'))) {
      if (formatRetry < 1) {
        formatRetry++;
        post('system', 'system', '验收结论格式不对，已让 ' + dn(reviewer.id) + ' 重答一次（最后一行必须是 {"verdict":"pass 或 reject","reason":"..."}）。');
        continue;
      }
      post('system', 'system', '验收人 ' + dn(reviewer.id) + ' 连续给不出规范结论，任务 ' + task.id + ' 按“未通过”处理。');
      return { verdict: 'reject', reason: '验收结论无效' };
    }
    let verdict = j.verdict, reason = String(j.reason || '');
    if (state.pendingVeto && vetoRedo < 3) {
      state.pendingVeto = false; vetoRedo++;
      post('system', 'system', '用户否决了这次验收，请领导重新验收。');
      continue;
    }
    state.pendingVeto = false;
    return { verdict: verdict, reason: reason, reviewed:true };
  }
}

// Reusable drafts live in this chat's reserved folder, outside the list of
// submitted files. Task identifiers are model output, never path components.
function draftRoot() { return '.macs-prep-'+hashDelivery(DATA_DIR).slice(0,12); }
function draftPath(task) {
  return draftRoot()+'/'+hashDelivery(JSON.stringify([state.project?.startedAt,task.id])).slice(0,12);
}
function listWorkspaceFiles() {
  const out = Object.create(null);
  const root = state.workspace;
  const drafts = draftRoot();
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      if (it.name === '.git' || it.name === 'node_modules') continue;
      if (!depth && it.isDirectory() && it.name.toLowerCase()===drafts) continue;
      const full = path.join(dir, it.name);
      if (path.resolve(full)===path.resolve(DATA_DIR,'attachments')) continue;
      if (it.isDirectory()) { walk(full, depth + 1); continue; }
      if (!it.isFile()) continue;
      try {
        const st = fs.statSync(full);
        out[path.relative(root, full)] = deliveryStat(st);
      } catch (e) {}
    }
  };
  walk(root, 0);
  return out;
}
function workspaceDiff(before, after, onlyPath) {
  const files = [];
  for (const [rel, info] of Object.entries(after)) {
    if (onlyPath && rel !== onlyPath) continue;
    const old = before[rel];
    if (!old || old.stamp !== info.stamp) {
      files.push({ path: rel, size: info.size, mtime: info.mtime });
      if (files.length >= 100) break;
    }
  }
  return files;
}
// 交付以群聊内的工作区、规范相对路径、磁盘版本为单位。旧任务仅为首次迁移提供线索。
const deliveryCrypto = require('node:crypto');
const deliveryWriters = new Set();
const hashDelivery = s => deliveryCrypto.createHash('sha256').update(s).digest('hex').slice(0,32);
function deliveryScope() {
  let base = path.resolve(state.workspace);
  try { base = fs.realpathSync(base); } catch {}
  return hashDelivery(process.platform === 'win32' ? base.toLowerCase() : base);
}
function deliveryStat(stat) {
  return { size: stat.size, mtime: stat.mtimeMs, stamp: [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(':') };
}
function deliveryVersion(scope, rel, info) { return hashDelivery(scope + '\0' + rel + '\0' + info.stamp); }
function initDeliveries() {
  const scope = deliveryScope();
  const firstUpgrade = !state.legacyDeliveryScope;
  state.deliveryLedger ||= {};
  state.legacyDeliveryScope ||= scope;
  for (const task of state.tasks || []) for (const file of task.files || []) file.scope ||= state.legacyDeliveryScope;
  // 旧记录只在升级时按当时的工作区和磁盘版本绑定，日后同名替换不得沿用审批。
  let persist = false;
  if (firstUpgrade && (Object.keys(state.fileDecisions).length || state.tasks?.some(t=>t.files?.length))) {
    const tasks = deliveryTasks(scope);
    const files = listWorkspaceFiles();
    const ledger = deliveryLedger(scope);
    for (const rel of new Set([...tasks.keys(),...Object.keys(state.fileDecisions)])) {
      if (!files[rel] || Object.hasOwn(ledger,rel)) continue;
      const { size,mtime,path:unused,...entry } = describeDelivery(scope,rel,files[rel],tasks.get(rel),true);
      putDelivery(scope,rel,entry);
    }
    persist = true;
  }
  for (const entries of Object.values(state.deliveryLedger)) {
    for (const entry of Object.values(entries)) {
      if (entry.decision?.stage === 'working') { entry.decision.stage = 'interrupted'; persist=true; }
    }
  }
  if (persist && !saveState()) post('system','error','旧交付记录暂未保存，请检查磁盘空间。');
}
function deliveryLedger(scope) {
  return state.deliveryLedger[scope] ||= {};
}
function putDelivery(scope, rel, data) {
  Object.defineProperty(deliveryLedger(scope), rel, { value: data, configurable: true, enumerable: true, writable: true });
}
function deliveryTasks(scope) {
  const byPath = new Map();
  for (const task of state.tasks || []) for (const file of task.files || []) {
    if (file.scope !== scope) continue;
    const found = byPath.get(file.path);
    if (found && found.file.mtime === file.mtime && found.task.assignee !== task.assignee) found.ambiguous = true;
    else if (!found || file.mtime > found.file.mtime) byPath.set(file.path, {file,task});
  }
  return byPath;
}
function describeDelivery(scope, rel, info, oldTask, importLegacy = false) {
  const version = deliveryVersion(scope, rel, info);
  const ledger = deliveryLedger(scope);
  const saved = Object.hasOwn(ledger, rel) ? ledger[rel] : null;
  const entry = saved?.version === version ? saved : null;
  const old = importLegacy && !saved && oldTask && oldTask.file.mtime === info.mtime && oldTask.file.size === info.size && !oldTask.ambiguous ? oldTask : null;
  const legacy = importLegacy && !saved && scope === state.legacyDeliveryScope && Object.hasOwn(state.fileDecisions, rel) ? state.fileDecisions[rel] : null;
  let decision = entry?.decision || null;
  if (legacy && legacy.at >= info.mtime && (!legacy.version || legacy.version === version)) decision = legacy;
  if (!decision && (old?.task.userApproved || old?.task.userRejected)) decision = { verdict: old.task.userApproved ? 'pass' : 'reject' };
  const previous = entry?.previous || (!entry && saved?.decision?.verdict === 'reject' ? saved.decision : null);
  return {
    path: rel, size: info.size, mtime: info.mtime, version,
    member: entry?.member || old?.file.member || old?.task.assignee || '',
    taskId: entry?.taskId || old?.task.id || '',
    summary: entry?.summary || old?.task.title || '',
    ...(entry?.tool ? {tool:entry.tool} : {}),
    deliveredAt: entry?.deliveredAt || old?.file.deliveredAt || info.mtime, decision, previous
  };
}
function deliverySnapshot() {
  const scope = deliveryScope(), files = listWorkspaceFiles(), tasks = deliveryTasks(scope), ledger = deliveryLedger(scope);
  const writers = [...deliveryWriters].filter(w => w.scope === scope);
  // 在成员回复前保留已展示的上一版，灰掉审批，避免半成品和临时文件抢占预览。
  const updating = new Set();
  for (const w of writers) {
    for (const [rel,info] of Object.entries(w.before)) {
      if (files[rel]?.stamp === info.stamp || updating.has(rel)) continue;
      if (files[rel] && Object.hasOwn(ledger,rel) && ledger[rel].version===deliveryVersion(scope,rel,files[rel])) continue;
      if (writers.some(other=>!Object.hasOwn(other.before,rel))) continue;
      files[rel]=info; updating.add(rel);
    }
  }
  const items = Object.entries(files).filter(([rel, info]) => {
    if (/^~\$/.test(path.basename(rel))) return false;
    if (!writers.length || updating.has(rel) || (Object.hasOwn(ledger,rel) && ledger[rel].version === deliveryVersion(scope, rel, info))) return true;
    return writers.every(w => w.before[rel]?.stamp === info.stamp);
  }).sort((a,b) => b[1].mtime - a[1].mtime);
  const workspaceFiles = items.slice(0,200).map(([p,f]) => ({path:p,size:f.size,mtime:f.mtime}));
  const deliveries = items.filter(([rel], i) => i < 200 || tasks.has(rel) || Object.hasOwn(ledger,rel) || (scope === state.legacyDeliveryScope && Object.hasOwn(state.fileDecisions,rel)))
    .map(([rel, info]) => {
      const f = describeDelivery(scope, rel, info, tasks.get(rel));
      if (updating.has(rel)) f.updating=true;
      return f;
    });
  return { workspaceFiles, deliveries, deliveryScope: scope, deliveryApi: 1, revisionActive: !!activeRevision };
}
function startDeliveryCapture(member, opts) {
  if (state.mode !== 'write' || !['say','deliver','prepare'].includes(opts.type || 'say')) return null;
  const w = { scope: deliveryScope(), member: member.id, taskId: opts.task || '', before: listWorkspaceFiles(), overlap: false, revision: opts.revision, draft:opts.type==='prepare' };
  for (const other of deliveryWriters) if (other.scope === w.scope && other.member !== w.member) other.overlap = w.overlap = true;
  deliveryWriters.add(w);
  return w;
}
// 并行交付只匹配完整的相对路径或本批次唯一的文件名，避免把 ax.txt 当成 x.txt。
const normalizeDeliveryPath = s => String(s).replace(/\\/g, '/').toLowerCase();
function mentionOffset(line, key) {
  let pos = -1;
  while ((pos = line.indexOf(key, pos + 1)) !== -1) {
    const end = pos + key.length;
    if (pos && /[\p{L}\p{N}_.-]/u.test(line[pos-1])) continue;
    if (/[\p{L}\p{N}_/-]/u.test(line[end] || '') || (line[end] === '.' && /\w/.test(line[end+1] || ''))) continue;
    return pos;
  }
  return -1;
}
function deliveryNote(lines, key, name, unique) {
  for (const {line,lower} of lines) {
    let match = key, pos = (key === name && !unique) ? -1 : mentionOffset(lower,key);
    if (pos < 0 && unique && key !== name) { match=name; pos=mentionOffset(lower,name); }
    if (pos < 0) continue;
    const clean = s => s.replace(/\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/[*\x60]/g,'')
      .replace(/^\s*(?:\d+[.)、]\s*)?[#>\s:：|•—–()（）【】「」《》“”‘’",，'\[\]-]+/,'')
      .replace(/[\s:：|•—–【】「」《》“”‘’",，'\[\]-]+$/,'').trim();
    const tail = clean(line.slice(pos + match.length).replace(/^\]\([^)]*\)/,''));
    const head = clean(line.slice(0,pos).replace(/\[[^\]]*\]\([^)]*$/,'').replace(/(?:[A-Za-z]:)?[^\s]*[\\/]$/,''));
    const detail = [tail,head].find(part => part && !/^(?:已)?(?:生成|提交|交付|保存|完成|更新|创建|文件|修改|下载)(?:了|文件)?[。.!！]?$/.test(part) && /[\p{L}\p{N}]/u.test(part));
    return { detail:detail || '' };
  }
  return null;
}
function finishDeliveryCapture(w, reply) {
  if (!w) return;
  deliveryWriters.delete(w);
  if (w.draft || !reply || w.scope !== deliveryScope() || /^NO_?REPLY\b/i.test(reply.trim())) return;
  const scope = w.scope, ledger = deliveryLedger(scope), after = listWorkspaceFiles();
  const task = w.taskId && state.tasks.find(t => t.id === w.taskId &&
    (!w.revision || t.files?.some(f=>f.path===w.revision.path && f.scope===scope && (!f.version || f.version===w.revision.version))));
  const changed = workspaceDiff(w.before, after, w.revision?.path).filter(f => !/^~\$/.test(path.basename(f.path)));
  const lines = String(reply).split(/\r?\n/).filter(s=>s.trim()).map(line=>({line,lower:normalizeDeliveryPath(line)}));
  const associated = [];
  const names = new Map();
  for (const f of changed) {
    const name=normalizeDeliveryPath(path.basename(f.path));
    names.set(name,(names.get(name)||0)+1);
  }
  for (const f of changed) {
    const rel = f.path, name = normalizeDeliveryPath(path.basename(rel)), key = normalizeDeliveryPath(rel);
    const note = deliveryNote(lines,key,name,names.get(name)===1);
    if (w.overlap && !note && !w.revision) continue;
    const version = deliveryVersion(scope, rel, after[rel]);
    const prev = Object.hasOwn(ledger,rel) ? ledger[rel] : null;
    if (prev?.version === version) continue;
    const fallback = changed.length === 1 && !note ? lines[0]?.line.replace(/^[#>*\s-]+/,'').replace(/[*\x60]/g,'') : '';
    const summary = truncate(oneLine(note?.detail || task?.title || fallback || ''),100);
    const deliveredAt = Date.now();
    const record = { version, member:w.member, deliveredAt, taskId:task?.id || w.revision?.taskId || '', summary };
    if (prev?.decision?.verdict === 'reject') record.previous = { ...prev.decision, stage:'revised' };
    putDelivery(scope,rel,record);
    associated.push({ ...f, member:w.member, deliveredAt, scope, version });
  }
  if (task && associated.length) {
    const all = new Map((task.files || []).map(f => [f.scope + '\0' + f.path,f]));
    for (const f of associated) all.set(scope + '\0' + f.path,f);
    task.files = [...all.values()];
  }
  if (associated.length && !saveState()) post('system','error','交付信息暂未保存，请检查磁盘空间。');
}

// 本地建模。确认和进程只保留在当前引擎，重启不会重新发起调用。
let scadJob = null, scadEpoch = deliveryCrypto.randomInt(1,2**40), scadProgram;
function detectScad() {
  if (scadProgram === undefined) scadProgram = scad.findProgram();
  return scadProgram;
}
function scadSnapshot() {
  const program = detectScad();
  return { ...state.openscad, file:program?.file || '', detected:!!program, epoch:scadEpoch, job:scadJob?.view || null };
}
function scadContext() {
  const { enabled, policy, facets } = state.openscad;
  if (!enabled || policy === 'deny' || state.mode !== 'write' || state.halted || abortFlag || !detectScad()) return null;
  return { epoch:scadEpoch, policy, facets, program:scadProgram, scope:deliveryScope(), workspace:state.workspace };
}
function scadInstructions(ctx, opts) {
  if (!ctx || !['say','deliver'].includes(opts.type || 'say') || ['discuss','elect'].includes(state.phase) || opts.what === '总结') return '';
  return [
    '本群可用本机工具 OpenSCAD。仅在用户确实要求生成或修改三维零件且尺寸明确时自行决定调用。咨询、引用示例、缺少关键尺寸时只答复或澄清。',
    '调用时只用一句简短的零件说明，另起一行输出唯一一个以 ```macs-openscad 开始、以 ``` 结束的代码块，两个围栏分别独占一行，内部写完整独立的 OpenSCAD 2021.01 三维几何源码，单位 mm。',
    '由 MACS 核对授权、运行并登记 .scad 与 .stl。不要自己运行命令、访问接口或写入这些文件，不要预报交付成功。禁用 include/use/import/surface/text/echo 等外部依赖与调试指令，默认 $fn=' + ctx.facets + '，如需指定只用不超过 128 的整数。'
  ].join('\n');
}
function invalidateScad(reason) {
  scadEpoch++;
  if (scadJob) {
    scadJob.reason=reason;
    scadJob.controller.abort();
    scadJob.resolve?.(false);
  }
}
function checkScadContext(ctx) {
  if (!ctx || !state.openscad.enabled) throw Error('请先在工具设置中为本群启用 OpenSCAD。');
  if (state.openscad.policy==='deny') throw Error('本群不允许使用 OpenSCAD。');
  if (state.mode!=='write') throw Error('工作区当前仅查看，请先允许在工作区内修改。');
  if (state.halted || abortFlag) throw Error('群聊已暂停或叫停，请先恢复。');
  if (!detectScad()) throw Error('未找到 OpenSCAD，请在工具设置中重新检测。');
  if (ctx.epoch!==scadEpoch || ctx.scope!==deliveryScope() || ctx.workspace!==state.workspace ||
      ctx.program?.stamp!==scadProgram.stamp) throw Error('工作区或工具设置已变更，请重新发起。');
}
function scadRevision(ref, scope, ai) {
  if (!ref) return null;
  const ledger=deliveryLedger(scope), files=listWorkspaceFiles(), rel=ref.path;
  const original=typeof rel==='string' && Object.hasOwn(ledger,rel) && ledger[rel];
  const tool=original?.tool, d=original?.decision;
  if (ref.scope!==scope || tool?.id!=='openscad' || original.version!==ref.version || !files[rel] ||
      deliveryVersion(scope,rel,files[rel])!==ref.version || d?.verdict!=='reject' || d.at!==ref.at ||
      (ai ? d.stage!=='working' || d.to!==ai : d.stage!=='waiting' || d.to!=='OpenSCAD') ||
      !files[tool.source] || deliveryVersion(scope,tool.source,files[tool.source])!==tool.sourceVersion)
    throw Error('原文件或反馈已更新，请重新打开交付区。');
  return original;
}
function scadRevisionText(scope,file,d) {
  const ref={scope,path:file.path,version:file.version,at:d.at};
  const original=scadRevision(ref,scope,d.to);
  const src=fs.readFileSync(path.join(state.workspace,original.tool.source),'utf8');
  return revisionMessage(file.path,d)+'\n请根据反馈修订下方的模型，提交一个 macs-openscad 代码块，由工具生成新版本，保留原文件。未填写反馈时先复查原需求。\n'+scad.validateSource(src);
}
function publishScad(job,result) {
  const {ctx,view,ref,ai,taskId}=job, {scope}=ctx;
  checkScadContext(ctx);
  const original=scadRevision(ref,scope,ai);
  const root=fs.realpathSync(ctx.workspace);
  const ledger=deliveryLedger(scope), before=new Map(), created=[];
  const task=taskId && state.tasks.find(t=>t.id===taskId);
  const wasFiles=task?.files, wasDecision=original?.decision;
  let src,stl;
  try {
    const write=(rel,content)=>{
      const full=path.join(root,rel);
      const fd=fs.openSync(full,'wx');
      created.push({full,ino:fs.fstatSync(fd).ino});
      try { fs.writeFileSync(fd,content); } finally { fs.closeSync(fd); }
      const info=deliveryStat(fs.statSync(full));
      return {path:rel,scope,version:deliveryVersion(scope,rel,info),size:info.size,mtime:info.mtime};
    };
    let base=view.name;
    for (let i=2;['.scad','.stl'].some(ext=>fs.existsSync(path.join(root,base+ext)));i++) {
      if (i>9999) throw Error('同名文件太多，请更改模型名称。');
      base=view.name+'-'+i;
    }
    src=write(base+'.scad',view.source);
    stl=write(base+'.stl',result.data);
    const deliveredAt=Date.now(), member=ai || 'OpenSCAD';
    const tool={id:'openscad',source:src.path,sourceVersion:src.version,mesh:stl.path,
      meshVersion:stl.version,dims:result.dims,triangles:result.triangles,facets:ctx.facets};
    const dims=result.dims.join(' × ')+' mm';
    const entries=[src,stl].map(f=>{
      before.set(f.path, Object.hasOwn(ledger,f.path) ? ledger[f.path] : null);
      const record={version:f.version,member,taskId:taskId || '',deliveredAt,tool,
        summary:[f===src?'参数源码':'三维模型',view.summary.includes(dims)?'':dims,view.summary].filter(Boolean).join(' · ').slice(0,160)};
      if (original) record.previous={...wasDecision,stage:'revised',path:ref.path};
      putDelivery(scope,f.path,record);
      return {...f,member,deliveredAt};
    });
    if (original) original.decision={...wasDecision,stage:'revised',replacement:ref.path===original.tool.source?src.path:stl.path};
    if (task) task.files=[...(wasFiles || []),...entries];
    if (!saveState()) throw Error('无法保存交付信息，请检查磁盘空间。');
    return 'OpenSCAD 已交付 '+stl.path+' 和 '+src.path+'，外形尺寸 '+dims+'。';
  } catch (error) {
    if (original) original.decision=wasDecision;
    if (task) task.files=wasFiles;
    for (const [rel,old] of before) { if(old) putDelivery(scope,rel,old); else delete ledger[rel]; }
    for (const {full,ino} of created) try { if(fs.lstatSync(full).ino===ino) fs.unlinkSync(full); } catch {}
    throw error.code ? Error('无法写入工作区，请检查目录、文件名或磁盘空间。') : error;
  }
}
function startScad(ctx,request,ai='',opts={}) {
  checkScadContext(ctx);
  if (scadJob) throw Error('本群已有一个建模请求，请稍后再试。');
  const source=scad.prepare(request.source,ctx.facets);
  const ref=request.revision || null;
  const original=scadRevision(ref,ctx.scope,ai);
  const name=scad.label(request.name || original?.tool.source.slice(0,-5) || '模型');
  const summary=String(request.summary || '').replace(/[\x00-\x1f]/g,' ').trim().slice(0,120);
  const ask=ctx.policy==='ask', id=deliveryCrypto.randomUUID();
  const view={ id, name, summary, source, from:ai || 'user', stage:ask?'confirm':'running',
    workspace:ctx.workspace, expires:ask?Date.now()+300000:0, revision:ref?.path || '' };
  const job=scadJob={view,ctx,ai,ref,taskId:opts.task || original?.taskId || '',controller:new AbortController()};
  if (!ai) {
    flowRunning=true;
    post('user','user','@OpenSCAD '+(ref?'修改':'生成')+'「'+name+'」'+(summary?' · '+summary:''),{to:'OpenSCAD'});
  }
  const done=(async()=>{
    let timer;
    try {
      if (ask) {
        if (ai) setStatus(ai,'working','等待建模确认');
        const ok=await new Promise(resolve=>{
          job.resolve=resolve;
          timer=setTimeout(()=>{job.reason='建模确认已过期。';resolve(false);},300000);
        });
        clearTimeout(timer);
        job.resolve=null;
        if(!ok || job.controller.signal.aborted) throw Error(job.reason || '已拒绝本次建模，未生成文件。');
      }
      checkScadContext(ctx);
      view.stage='running';
      if(ai) setStatus(ai,'working','OpenSCAD 建模中');
      const result=await scad.render(ctx.program,source,ctx.facets,job.controller.signal);
      if(job.controller.signal.aborted) throw Error('建模已取消。');
      const message=publishScad(job,result);
      if (!ai) post('system','system',message);
      return message;
    } catch (error) {
      post('system',job.reason?'system':'error',(ai?dn(ai)+' · ':'')+'OpenSCAD · '+(job.reason || error.message));
      return null;
    } finally {
      clearTimeout(timer);
      if (scadJob===job) scadJob=null;
      if (!ai) { flowRunning=false; saveState(); }
    }
  })();
  return {id,done};
}
async function maybeRunScad(text,ctx,member,opts) {
  if (!/^[ \t]*```macs-openscad/im.test(String(text))) return text;
  try {
    if (!scadInstructions(ctx,opts)) throw Error('本次发言未获准使用建模工具。');
    const request=scad.extract(text);
    if (!request) throw Error('建模请求格式不完整。');
    if (opts.revision?.tool?.id==='openscad') {
      request.revision={scope:ctx.scope,path:opts.revision.path,version:opts.revision.version,at:activeRevision?.at};
    }
    const result=await startScad(ctx,request,member.id,opts).done;
    if (!result) return null;
    return (request.summary ? request.summary+'\n' : '')+result;
  } catch(error) {
    post('system','error',dn(member.id)+' · OpenSCAD · '+error.message);
    return null;
  }
}
async function scadApi(req,res) {
  const fail=(error,code=409)=>sendJson(res,{error},code);
  if (req.headers['x-macs-tools']!=='1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
    return fail('请从 MACS 打开工具。',403);
  let j;
  try { j=JSON.parse(await readBody(req,120000)); } catch {}
  if (!j || typeof j.action!=='string') return fail('无效的工具请求。',400);
  if (j.action==='decision') {
    const job=scadJob;
    if (!job || job.view.id!==j.id || job.controller.signal.aborted) return fail('请求已结束，请刷新。');
    if (j.choice==='cancel' && job.view.stage==='running') {
      job.reason='已取消建模。';
      job.controller.abort();
    } else if (['approve','reject'].includes(j.choice) && job.view.stage==='confirm' && job.resolve) {
      if (Date.now()>=job.view.expires) { job.reason='建模确认已过期。'; job.resolve(false); return fail(job.reason); }
      if (j.choice==='reject') job.reason='已拒绝本次建模，未生成文件。';
      job.resolve(j.choice==='approve');
      job.resolve=null;
    } else return fail('本次操作已失效。');
    return sendJson(res,{ok:true});
  }
  if (j.scope!==deliveryScope() || j.epoch!==scadEpoch) return fail('工作区或工具设置已更新，请重新打开。');
  if (j.action==='configure') {
    const next=scad.settings(j.settings);
    if (!next) return fail('工具设置无效。',400);
    const old=state.openscad;
    if (JSON.stringify(next)!==JSON.stringify(old)) {
      state.openscad=next;
      if (!saveState()) { state.openscad=old; return fail('设置未保存，请检查磁盘空间。',500); }
      invalidateScad('工具设置已变更，已取消上次请求。');
    }
    return sendJson(res,{ok:true,tool:scadSnapshot()});
  }
  if (j.action==='permit') {
    if (!state.openscad.enabled || state.openscad.policy==='deny' || !detectScad()) return fail('请核对当前工具设置。');
    if (state.mode!=='read' || state.halted || flowRunning || scadJob) return fail('群聊状态或权限已变化，请重新核对。');
    state.mode='write';
    if (!saveState()) { state.mode='read'; return fail('权限未保存，请检查磁盘空间。',500); }
    invalidateScad('工作区权限已变更。');
    post('system','system','已允许本群成员和工具在当前工作区内修改文件。');
    return sendJson(res,{ok:true,tool:scadSnapshot()});
  }
  if (j.action==='detect') {
    const found=scad.findProgram();
    if (found?.stamp!==scadProgram?.stamp) invalidateScad('本机程序已变更，请重新发起。');
    scadProgram=found;
    return sendJson(res,{ok:true,tool:scadSnapshot()});
  }
  if (!['run','design'].includes(j.action)) return fail('未知的工具操作。',400);
  if (flowRunning || scadJob) return fail('当前群聊正在工作，请稍后再试。');
  try {
    const ctx={ ...state.openscad, program:detectScad(), scope:j.scope, epoch:j.epoch, workspace:state.workspace };
    checkScadContext(ctx);
    if (j.action==='design') {
      const member=memberById(j.member);
      const goal=typeof j.goal==='string'?j.goal.trim():'';
      if (!goal || goal.length>4000 || !member?.enabled || member.kind==='self' || member.id!==j.member || j.confirmMember!==true)
        return fail('请选择本群成员并填写建模需求。',400);
      const text='请使用本群 OpenSCAD 工具建模，尺寸不明确时先询问我。\n'+goal;
      post('user','user','@'+dn(member.id)+' '+text,{to:member.id});
      void askOnce(member.id,text);
      return sendJson(res,{ok:true});
    }
    const job=startScad(ctx,j);
    return sendJson(res,{ok:true,id:job.id});
  } catch(error) { return fail(error.message); }
}

// 打回先持久化意见，随后只调用被点名的一位成员。只读、忙碌、暂停或重启后需要手动开始。
let activeRevision = null;
function revisionReady(member) {
  return !!member?.enabled && member.kind !== 'self' && state.mode === 'write' && !flowRunning && !state.halted && !abortFlag;
}
function revisionMessage(rel,d) {
  if (d.to==='OpenSCAD') return ['已打回「'+rel+'」，可在交付区调整模型并生成新版。',d.issue && '情况反馈：'+d.issue,d.wish && '希望如何修改：'+d.wish].filter(Boolean).join('\n');
  const lead = d.stage === 'waiting' ? '已记录文件「' + rel + '」的反馈，等待在交付区手动开始修改。负责成员为 ' + dn(d.to) + '。'
    : '用户打回了文件「' + rel + '」，请 @' + dn(d.to) + ' 修改。';
  return [lead, d.issue && '情况反馈：' + d.issue,
    d.wish && '希望如何修改：' + d.wish].filter(Boolean).join('\n');
}
async function runRevision(member, scope, file, record) {
  const d = record.decision;
  flowRunning = true;
  activeRevision = d;
  try {
    const instruction = file.tool?.id==='openscad' ? scadRevisionText(scope,file,d) : revisionMessage(file.path,d) + '\n' +
      '请只修改工作区中的这份文件，保留其他文件。根据反馈修订后保存到原相对路径并说明改动。没有填写反馈时，请按原需求自行复查并改进；如无法修改，说明原因。' +
      (file.summary ? '\n原交付说明：' + file.summary : '');
    const reply = await ask(member,instruction,{type:'deliver', status:'working', what:'修改交付文件', noMention:true, task:file.taskId || null, revision:file});
    if (record.decision.stage==='revised' || deliveryLedger(scope)[file.path]?.version !== file.version) d.stage = 'revised';
    else d.stage = reply ? 'unchanged' : 'failed';
  } catch (e) {
    d.stage = e.name === 'Abort' ? 'interrupted' : 'failed';
    if (d.stage === 'failed') post('system','error',dn(member.id) + ' 未能完成文件修改，请在交付区重试。');
  } finally {
    activeRevision = null;
    if (!finishFlow()) post('system','error','本次修改状态未能保存，请检查磁盘空间。');
  }
}
async function reviewDelivery(req,res) {
  let j;
  try { j = JSON.parse(await readBody(req)); } catch {}
  const fail = (code, error) => sendJson(res, {error}, code);
  if (!j || typeof j.path !== 'string' || typeof j.version !== 'string' || !['pass','reject','retry'].includes(j.verdict)) return fail(400,'invalid');
  const scope = deliveryScope();
  if (scope !== j.scope) return fail(409,'changed');
  const rel = j.path, info = listWorkspaceFiles()[rel];
  if (!info || !info.stamp || deliveryVersion(scope,rel,info) !== j.version) return fail(409,'changed');
  const file = describeDelivery(scope,rel,info,deliveryTasks(scope).get(rel));
  const retry = j.verdict === 'retry';
  if (retry ? (file.decision?.verdict !== 'reject' || ['working','revised'].includes(file.decision.stage) || file.decision.at !== j.at) : !!file.decision) return fail(409,'already');
  const ledger = deliveryLedger(scope), before = Object.hasOwn(ledger,rel) ? ledger[rel] : null;
  const record = { member:file.member, taskId:file.taskId, summary:file.summary, deliveredAt:file.deliveredAt, version:file.version };
  if (file.tool) record.tool=file.tool;
  if (file.previous) record.previous = file.previous;
  const d = record.decision = retry ? { ...file.decision } : { verdict:j.verdict, at:Date.now() };
  let member;
  if (d.verdict === 'reject') {
    const to=j.to || d.to || file.member, local=to==='OpenSCAD' && file.tool?.id==='openscad';
    member=local ? {id:to,kind:'local',enabled:true} : memberById(to);
    if (file.tool && !local && !scadContext()) return fail(409,'toolDisabled');
    if (!member?.enabled || member.kind === 'self') return fail(400,'member');
    if (retry && !local && !revisionReady(member)) return fail(409,'busy');
    if (retry) {
      d.returnedAt ||= d.at || Date.now();
      d.at = Math.max(Date.now(),(d.at || 0)+1);
    }
    if (!retry || j.to!=null || j.issue!=null || j.wish!=null) {
      if (['issue','wish'].some(k => j[k] != null && (typeof j[k] !== 'string' || j[k].length > 1500))) return fail(400,'invalid');
      d.issue = (j.issue ?? d.issue ?? '').trim();
      d.wish = (j.wish ?? d.wish ?? '').trim();
    }
    d.to = member.id;
    d.stage = !local && revisionReady(member) ? 'working' : 'waiting';
  }
  putDelivery(scope,rel,record);
  if (!saveState()) {
    if (before) putDelivery(scope,rel,before); else delete ledger[rel];
    return fail(500,'save');
  }
  if (!retry || j.to!=null || j.issue!=null || j.wish!=null) {
    if (member) post('user','user',revisionMessage(rel,d),{to:d.to,task:file.taskId || null});
    else post('system','system','用户通过了文件「' + rel + '」的交付。',{task:file.taskId || null});
  }
  if (d.stage === 'working') void runRevision(member,scope,file,record);
  return sendJson(res,{ok:true, version:file.version, decision:d});
}

// Dependencies gate the final delivery. A specifically identified independent
// part can start early, without treating its output as a passed dependency.
function waitingFor(task) {
  return (task.after||[]).filter(id=>!state.tasks.some(t=>t.id===id && t.status==='done'));
}
function preparationFor(task) {
  if (!task.after?.length || task.prepare===false) return '';
  if (typeof task.prepare==='string') return task.prepare;
  // Old plans have only "after". Permit a single head start on a fan-out,
  // never infer preparation for a join, a linear chain, or the upstream owner.
  if (task.after.length!==1) return '';
  const parent=task.after[0];
  if (!state.tasks.some(t=>t.id===parent && t.assignee!==task.assignee)) return '';
  return state.tasks.some(t=>t.assignee!==task.assignee && t.after?.length===1 && t.after[0]===parent)
    ? '先完成其中独立于前置结论的部分，产出可复用的内容、素材或结构草稿。' : '';
}
function taskInputs(task) {
  const lines=[];
  if(task.prepared) lines.push('你已完成的并行准备（复用已有成果，只补齐和核对）：\n'+task.prepared);
  if(task.prepareAttempted && state.mode==='write') lines.push('如有保存在 '+draftPath(task)+'/ 的材料，可复用。最终文件请放在工作区内的正常交付路径，草稿目录不计入交付。');
  for(const id of task.after||[]) {
    const dep=state.tasks.find(t=>t.id===id);
    if(dep?.status!=='done') continue;
    const result=messages.findLast(m=>m.task===id && m.from===dep.assignee && m.type==='deliver');
    const files=(dep.files||[]).filter(f=>f.scope===deliveryScope()).map(f=>f.path).slice(0,20);
    lines.push('已通过的前置任务 '+id+'「'+dep.title+'」：'+truncate(result?.text||dep.deliverable,1800)+
      (files.length?'\n文件：'+files.join('、'):''));
  }
  return lines.join('\n');
}
async function prepareTask(task, member) {
  const waiting=waitingFor(task);
  if(!waiting.length) return;
  const instruction=[election.selected(),'【并行准备】任务 '+task.id+'「'+task.title+'」。最终目标：'+task.deliverable+'。',preparationFor(task),
    '前置 '+waiting.join('、')+' 仍在进行。现在直接做可独立完成的工作，未核实处用占位符，不猜测、不等待、不定稿、不改其他人的文件。',
    state.mode==='write'?'文字草稿优先直接在回复中给出。确需保存素材，只能放在工作区内的草稿目录 '+draftPath(task)+'/ ，不得写入正式交付路径。':'只在回复中给出草稿，不写文件。',
    '若确实无可独立完成的内容，请明确指出缺少的输入。',
    '回复简明列出可复用的实际成果、相对路径和待核对项，稍后将接着完成。'].join('\n');
  const text=await ask(member,instruction,{type:'prepare',noMention:true,noPost:true,task:task.id,status:'working',what:'准备 '+task.id});
  task.prepareAttempted=true;
  if(text) {
    task.prepared=truncate(text,4000);
    post(member.id,'say','【'+task.id+' · 并行准备】'+truncate(text,600),{task:task.id});
  } else post('system','system',task.id+' 的并行准备未完成，前置通过后再做正式任务。');
  saveState();
}

function taskPerformance(id) {
  return state.performance[id] ||= {pass:0,reject:0,absent:0,firstPass:0,tasks:0};
}
async function deliverTask(task, member, run) {
  if(!run.started) {
    const p=taskPerformance(member.id);
    p.tasks=(p.tasks||0)+1;
    run.started=true;
  }
  task.status='in_progress'; saveState();
  const radarProbe={};
  const instruction=[election.selected(),
    '任务 '+task.id+'「'+task.title+'」交给你。交付物：'+task.deliverable+'。验收标准：'+task.criteria+'。'+
    '请沿用已有成果，留意用户补充要求，只修改本任务负责的文件。完成后列出实际交付的相对路径和内容摘要。',
    run.reason?'上次未通过，请针对以下意见修正：'+run.reason:'',taskInputs(task)].filter(Boolean).join('\n');
  const d=await ask(member,instruction,{type:'deliver',noMention:true,task:task.id,status:'working',radarProbe});
  if(!d) {
    task.status='blocked';
    post('system','system','任务 '+task.id+' 未收到交付，依赖它的任务暂不定稿。');
    saveState();return;
  }
  // Keep the review checkpoint separate from work. The assignee is now free
  // for another ready task, even if the leader is still busy elsewhere.
  const delivery=messages.findLast(m=>m.from===member.id && m.text===d && (m.task===task.id || member.kind==='self'));
  if(!delivery) throw Error('找不到 '+task.id+' 的交付记录。');
  task.pendingDelivery=delivery.id;
  if(!task.radarTrial) {
    task.radarTrial=electionRules.key();
    run.radarKey=radarProbe.key;
  }
  saveState();
}
async function inspectTask(task, reviewer, run) {
  const member=memberById(task.assignee);
  const delivery=messages.find(m=>m.id===task.pendingDelivery && m.from===member?.id);
  if(!delivery) throw Error('找不到 '+task.id+' 的待验收内容，请重新交付。');
  const p=taskPerformance(member.id);
  const result=await reviewTask(task,member,reviewer,delivery.text);
  if(run.radarKey && result.reviewed) modelRadar.verdict(run.radarKey,task.radarTrial,result.verdict==='pass');
  delete run.radarKey;
  delete task.pendingDelivery;
  if(result.verdict==='pass') {
    task.status='done'; p.pass++;
    if(!run.attempt) p.firstPass=(p.firstPass||0)+1;
    post('system','system','任务 '+task.id+' 验收通过。'+(result.reason?'理由：'+result.reason:''));
  } else if(!result.reviewed) {
    // An unavailable reviewer is not a reason to pay for another delivery.
    task.status='blocked'; task.pendingDelivery=delivery.id;
  } else {
    p.reject++; run.attempt++; run.reason=result.reason||'未说明';
    if(run.attempt>cfg.limits.maxRework) {
      task.status='rejected';
      post('system','system','任务 '+task.id+' 多次被打回，先搁置。');
    } else {
      task.status='assigned';
      post('system','system','任务 '+task.id+' 被打回：'+run.reason+'。由 '+dn(member.id)+' 重做。');
    }
  }
  saveState();
}

async function dispatchTasks() {
  const runs=new Map();
  for(const t of state.tasks) {
    if(t.status==='done')continue;
    if(t.pendingDelivery && !messages.some(m=>m.id===t.pendingDelivery && m.from===t.assignee)) delete t.pendingDelivery;
    t.status=t.pendingDelivery?'in_progress':'assigned';
    runs.set(t,{attempt:0,started:!!t.pendingDelivery});
  }
  saveState();
  const start=(task,member,kind,fn)=>{
    const job={task,kind};
    activeJobs.set(member.id,job);
    job.done=fn(task,member,runs.get(task)).catch(e=>{
      if(abortFlag || e.name==='Abort')return;
      task.status='blocked';
      post('system','error',task.id+' 暂停：'+truncate(e.message,180));
      saveState();
    }).finally(()=>activeJobs.delete(member.id));
  };
  try {
    for(;;) {
      await checkHalt();
      // Re-evaluate the whole graph on completion, never park a worker behind
      // the first blocked task in its list. A single session has one writer.
      const taken=new Set([...activeJobs.values()].map(j=>j.task));
      const ready=state.tasks.filter(t=>!taken.has(t)&&['assigned','in_progress'].includes(t.status));
      for(const member of activeMembers()) {
        if(activeJobs.has(member.id))continue;
        const mine=ready.filter(t=>t.assignee===member.id && !t.pendingDelivery);
        const review=member.id===state.leader && ready.find(t=>t.pendingDelivery && !waitingFor(t).length);
        const work=mine.find(t=>!waitingFor(t).length);
        if(review) start(review,member,'review',inspectTask);
        else if(work) start(work,member,'work',deliverTask);
        else {
          const prep=mine.find(t=>!t.prepareAttempted && !t.prepared && preparationFor(t) &&
            waitingFor(t).every(id=>state.tasks.some(d=>d.id===id && ['assigned','in_progress'].includes(d.status))));
          if(prep) start(prep,member,'prepare',prepareTask);
        }
      }
      if(!activeJobs.size) break;
      await Promise.race([...activeJobs.values()].map(job=>job.done));
    }
  } finally {
    await Promise.allSettled([...activeJobs.values()].map(job=>job.done));
  }
  await checkHalt();
  const unfinished=state.tasks.filter(t=>t.status!=='done');
  if(unfinished.length) {
    const blocked=unfinished.filter(t=>!waitingFor(t).length);
    throw Error('任务 '+(blocked.length?blocked:unfinished).map(t=>t.id).join('、')+' 尚未通过。已保留进度，检查后点「继续」重试。');
  }
}

// ---------- 主流程 ----------
async function runFlow() {
  if (!state.leader) await election.run();
  await checkHalt();
  state.phase = 'execute'; state.pendingVeto = false; saveState();
  let redo = 0;
  while (!state.tasks.length || (state.pendingVeto && redo < 3)) {
    state.pendingVeto = false; redo++;
    if (state.tasks.length) post('system', 'system', '用户否决了任务拆分，请领导重新拆分。');
    await runBreakdown();
  }
  const leader = memberById(state.leader);
  await dispatchTasks();
  await ask(leader, '所有任务已验收通过。请总结项目结果和遗留问题。', { type: 'say', what: '总结' });
  await checkHalt();
  while(projectReplies.size) {
    await Promise.allSettled([...projectReplies.values()]);
    await checkHalt();
  }
  state.phase = 'done'; saveState();
}

async function runProject() {
  try {
    await runFlow();
    post('system','system','【完成】项目流程结束。');
  } catch(e) {
    state.stoppedIn=state.phase; state.phase='stopped';
    if(e.name!=='Abort') post('system','error','【出错】'+e.message);
  } finally {
    if(projectReplies.size) await Promise.allSettled([...projectReplies.values()]);
    finishFlow();
  }
}

async function startProject(goal, type, attachmentMessage) {
  if (!activeMembers().length) return post('system','error','当前群聊仅有工具，请点击本群工具或输入 @OpenSCAD 开始建模。');
  if (flowRunning) { post('system', 'error', '已有项目在进行，请先 /stop。'); return; }
  if (!checkConnections(activeMembers())) return;
  if (!cfg.projectTypes[type]) type = '通用';
  closeAllSessions(); state.sessions = {}; state.seen = {};
  flowRunning = true; abortFlag = false; state.halted = false; state.haltReason = ''; state.stoppedIn = '';
  if (!state.title || state.title==='新群聊' || state.title===String(state.project?.goal||'').slice(0,30)) state.title=String(goal).slice(0,30);
  state.project = { goal, type, startedAt: new Date().toISOString() };
  if (attachmentMessage) state.project.attachmentMessage=attachmentMessage;
  state.round = 0; state.leader = null; state.scores = {}; state.tasks = []; state.pendingVeto = false;
  election.init();
  state.performance = {};
  for (const m of activeMembers()) state.performance[m.id] = { pass: 0, reject: 0, absent: 0, firstPass: 0, tasks: 0 };
  post('system', 'system', '【新项目】类型：' + type + '；目标：' + goal + '。' + permText());
  return runProject();
}

async function continueFlow(reattach=false) {
  if (flowRunning) { post('system', 'error', '流程正在进行。'); return; }
  if (!state.project) { post('system', 'error', '没有可以继续的项目。请重新发送消息。'); return; }
  if (state.election?.test && !testOverrides) return post('system','error','临时测试配置已结束，请先重新启用低成本测试，再继续。');
  if (!checkConnections(activeMembers())) return;
  flowRunning = true; abortFlag = false; state.halted = false; state.haltReason = ''; state.stoppedIn = '';
  if (!reattach) post('system', 'system', '【继续】从上次停下的地方继续。');
  return runProject();
}

function projectChatOpen() {
  return flowRunning && state.phase==='execute' && !!state.leader && !abortFlag;
}
function currentTasks() {
  return state.tasks.map(t=>{
    const job=[...activeJobs.values()].find(j=>j.task===t);
    const {prepared,pendingDelivery,...visible}=t;
    return {...visible,prepared:!!prepared,waitingFor:waitingFor(t),
      activity:job?.kind || (pendingDelivery && t.status==='in_progress'?'queuedReview':'')};
  });
}
function replyPrompt(member,text,detailed,files) {
  const states={prepare:'正在并行准备',work:'正在执行',review:'领导正在验收',queuedReview:'待领导验收',
    done:'已通过',rejected:'已退回',blocked:'搁置',assigned:'待办',in_progress:'进行中'};
  const tasks=currentTasks().map(t=>[
    t.id,t.title,dn(t.assignee),states[t.activity||t.status]||t.status,
    t.prepared && t.status==='assigned'?'已做准备':'',
    t.waitingFor.length?'等待 '+t.waitingFor.join('、'):''
  ].filter(Boolean).join(' · '));
  const recent=messages.filter(m=>['user','say','deliver','assign'].includes(m.type)).slice(-10);
  return ['【项目内即时答复】你是 '+dn(member.id)+'，当前领导是 '+dn(state.leader)+'。',
    '只在群里答复本条问题。你在独立的只读会话中，不操作工具，不写文件，不改分工，不中止或重启其他任务。'+
    '根据下方实际进度答复，不能查看工作会话的内部思考，不能假称已有结果或已执行改动。'+
    (member.id===state.leader?'若是新要求，说明对现有安排的影响，必要时建议调整。':''),
    '目标：'+truncate(state.project.goal,1600),'当前进度：',...tasks,
    tasks.length?'':'领导正在安排分工。','最近群消息：',...recent.map(fmtMsg),
    '本次用户消息：'+text,replyGuidance(detailed),chatFiles.describe(files)].join('\n');
}
async function replyInProject(member,text,attachmentMessage,detailed) {
  await checkHalt();
  if(!projectChatOpen())return;
  if(testOverrides && !testOverrides.has(member.id))
    return post('system','error',dn(member.id)+' 没有启用测试模型，本次未发送。');
  const probe={},started=Date.now();
  let dir;
  try {
    const account=selectedAccount(member);
    const files=chatFiles.sources(DATA_DIR,messages,attachmentMessage);
    const prompt=replyPrompt(member,text,detailed,files);
    const invoke={codex:runCodex,dsh:runDsh,mcode:runMcode,kimi:runKimi}[member.kind];
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'macs-ask-'));
    beginCall(member,account,probe);
    const reply=await invoke(member,prompt,account,dir,files,probe);
    if(abortFlag)return;
    if(!String(reply||'').trim() || /^NO_?REPLY\b/i.test(reply.trim()))throw Error('未收到有效答复');
    recordMetric(member.id,Date.now()-started,true,false,probe);
    post(member.id,'say',reply.trim());
  } catch(e) {
    if(abortFlag||e.name==='Abort')return;
    recordMetric(member.id,Date.now()-started,false,/timed? ?out|超时/i.test(e.message||''),probe);
    post('system','error',dn(member.id)+' 未能回复本条消息，原任务不受影响。'+truncate(e.message,160));
  } finally { closeIsolated(dir); }
}
function projectMessage(members,text,attachmentMessage) {
  if(state.halted) return post('system','system','项目已暂停，请恢复后重新发送。');
  const detailed=state.detailedReplies;
  if(attachmentMessage) {
    (state.project.extraFiles ||= []).push({id:attachmentMessage,to:members.map(m=>m.id)});
    saveState();
  }
  for(const m of members) {
    if(m.kind==='self') {
      post('system','system',dn(m.id)+' 为手动接入，请在群聊中直接回复用户，勿将答复作为任务交付。');
      continue;
    }
    // Answer same-recipient questions in order. Work, reviews and replies to
    // other members proceed independently, including while a CLI is busy.
    const prev=projectReplies.get(m.id)||Promise.resolve();
    const pending=prev.then(()=>replyInProject(m,text,attachmentMessage,detailed))
      .catch(e=>{if(!abortFlag)post('system','error',dn(m.id)+' 未能回复本条消息。');})
      .finally(()=>{if(projectReplies.get(m.id)===pending)projectReplies.delete(m.id);});
    projectReplies.set(m.id,pending);
  }
}

async function askOnce(id, text, attachmentMessage) {
  const m = memberById(id);
  if (!m) { post('system', 'error', '没有这个成员：' + id); return; }
  if (projectChatOpen()) return projectMessage([m],text,attachmentMessage);
  if (flowRunning) { post('system', 'error', '流程进行中，请等它结束或先 /stop。'); return; }
  if (!checkConnections([m])) return;
  flowRunning = true; abortFlag = false; state.halted = false; state.haltReason = '';
  try { await ask(m, text, { type: 'say', noMention: true, attachmentMessage }); }
  catch (e) { if (e.name !== 'Abort') post('system', 'error', dn(m.id) + ' 调用失败：' + e.message); }
  finally { finishFlow(); }
}

async function talkTo(members, text, attachmentMessage) {
  if (flowRunning) return;
  if (!checkConnections(members)) return;
  flowRunning = true; abortFlag = false; state.halted = false; state.haltReason = '';
  try {
    await settleAll(members.map(m => ask(m, '用户单独对你说：「' + text + '」。请直接回应他。', { type: 'say', noMention: true, what: '回应你', attachmentMessage })));
  } catch (e) { if (e.name !== 'Abort') post('system', 'error', '出错：' + e.message); }
  finally { finishFlow(); }
}

function projectTypeOf(text) {
  const m = text.match(/#(通用|写代码|写文档)/);
  return m ? m[1] : '通用';
}

async function broadcast(text, attachmentMessage) {
  if (flowRunning) return;
  if (cfg.plainRule === 'mention-only') return;
  if (!checkConnections(activeMembers())) return;
  flowRunning = true; abortFlag = false; state.halted = false; state.haltReason = '';
  try {
    await settleAll(activeMembers().map(async m => {
      let instr = '用户发了一条群消息：「' + text + '」。群里所有成员都读到了。';
      instr += cfg.plainRule === 'all-reply'
        ? '请回应这条消息。'
        : '请你自己判断这条消息需不需要你回答：需要就正常回答；不需要就只回复 NO_REPLY，不要加别的字。';
      const reply = await ask(m, instr, { type: 'say', noPost: true, noMention: true, what: '看群消息', attachmentMessage });
      if (reply === null) return;
      if (/^NO_?REPLY\b/i.test(reply.trim())) {
        post('system', 'system', '（' + dn(m.id) + ' 已读未答）');
        setStatus(m.id, 'read', '已读未答');
      } else {
        post(m.id, 'say', reply.trim());
      }
      state.seen[m.id] = state.nextId - 1;
    }));
  } catch (e) { if (e.name !== 'Abort') post('system', 'error', '出错：' + e.message); }
  finally { finishFlow(); }
}

// ---------- 用户指令 ----------
const HELP = [
  '指令：',
  '空闲时，多人群打开选举后，发消息或附件会让全员独立提案、匿名互评。关闭后正常群聊。项目执行时，普通消息发给领导，@成员 或 /ask 可直接提问，不打断工作。输入 @OpenSCAD 可打开建模工具。',
  '/task [#类型] <目标>   开始一个新项目（类型：' + Object.keys(cfg.projectTypes).join(' / ') + '）',
  '/ask <成员> <话>       点名某个 AI 说一次',
  '/newsession <成员>     让某个 AI 下次发言时重开一个会话（平时用不到）',
  '/stop 叫停   /pause 暂停   /resume 恢复   /continue 从叫停处继续',
  '/mode read|write       切换「仅查看 / 工作区内修改」',
  '/workspace <目录>      设定工作区',
  '/leader <成员>         选择方案或指定领导',
  '/reassign <任务号> <成员>  改派任务',
  '/veto                  否决领导上一条决定',
  '/help'
].join('\n');

function handleUserCommand(text, attachmentMessage) {
  const t = text.trim();
  if (!/^(?:\/|\x60\x60\x60)/.test(t) && /^[^@＠\r\n]*(?<![a-z0-9_.+-])[@＠]openscad(?![a-z0-9_.])/i.test(t)) return post('system','system','请在聊天输入框发送 @OpenSCAD，或在本群工具中打开建模。');
  if (!activeMembers().length && !/^\/(?:mode|workspace|stop|pause|resume|help)\b/i.test(t))
    return post('system','system','本群没有 AI 成员，请打开本群工具或输入 @OpenSCAD。');
  let m;
  if (t === '/stop') return setHalt('用户叫停', true);
  if (t === '/pause') return setHalt('用户暂停', false);
  if (t === '/resume') {
    if (!flowRunning && state.phase==='stopped' && state.project) return post('system','system','项目已叫停，请从停止处继续。');
    if (abortFlag && flowRunning) return post('system','system','正在停止，请稍候。');
    return clearHalt();
  }
  if (t === '/continue') return continueFlow();
  if (t === '/help') return post('system', 'system', HELP);
  if (t === '/veto') { state.pendingVeto = true; saveState(); return post('system', 'system', '【否决】用户否决了领导上一条决定，请领导重新决定。'); }
  if ((m = t.match(/^\/mode\s+(read|write)$/i))) {
    if (m[1].toLowerCase()!==state.mode) stopKimi();
    if (m[1].toLowerCase()!==state.mode) invalidateScad('工作区权限已变更，已取消建模。');
    state.mode = m[1].toLowerCase(); saveState();
    return post('system', 'system', '【权限切换】' + permText());
  }
  if ((m = t.match(/^\/workspace\s+(.+)$/i))) {
    const p = path.resolve(m[1].trim().replace(/^"|"$/g, ''));
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return post('system', 'error', '目录不存在：' + p);
    if (activeRevision) return post('system', 'error', '请等文件修改结束后再切换工作区。');
    invalidateScad('工作区已切换，已取消建模。');
    state.workspace = p; saveState();
    closeAllSessions(); state.sessions = {}; state.seen = {};
    return post('system', 'system', '【工作区】已设为 ' + p + '；各 AI 的会话已重置。');
  }
  if ((m = t.match(/^\/leader\s+(\S+)$/i))) {
    const mem = memberById(m[1]);
    if (!mem) return post('system', 'error', '没有这个成员：' + m[1]);
    if (election.isActive()) {
      const outcome=election.act({action:'select',id:mem.id,token:election.info().token});
      if(outcome.error) post('system','error',outcome.error);
      return;
    }
    if(state.phase==='stopped' && state.election && !state.leader) return post('system','system','请先 /continue 恢复选举。');
    state.leader = mem.id; saveState();
    return post('system', 'system', '【改派】用户指定领导为 ' + dn(mem.id) + '。');
  }
  if ((m = t.match(/^\/reassign\s+(\S+)\s+(\S+)$/i))) {
    const task = state.tasks.find(x => x.id.toLowerCase() === m[1].toLowerCase());
    const mem = memberById(m[2]);
    if (!task) return post('system', 'error', '没有这个任务：' + m[1]);
    if (!mem) return post('system', 'error', '没有这个成员：' + m[2]);
    if ([...activeJobs.values()].some(j=>j.task===task)) return post('system','error','该任务正在运行，请在本轮结束或停止后改派。');
    if(task.assignee!==mem.id) delete task.pendingDelivery;
    task.assignee = mem.id; if (task.status !== 'done') task.status = 'assigned'; saveState();
    return post('system', 'system', '【改派】任务 ' + task.id + ' 改由 ' + dn(mem.id) + ' 负责。');
  }
  if ((m = t.match(/^\/newsession\s+(\S+)$/i))) {
    const mem = memberById(m[1]);
    if (!mem) return post('system', 'error', '没有这个成员：' + m[1]);
    if (mem.kind === 'self') return post('system', 'error', dn(mem.id) + ' 的会话不由程序管理。');
    closeMemberSession(mem);
    return post('system', 'system', '【新会话】' + dn(mem.id) + ' 下次发言时开始一个新会话。');
  }
  if ((m = t.match(/^\/task\s+(?:#(\S+)\s+)?([\s\S]+)$/i))) return startProject(m[2].trim(), m[1] || '通用', attachmentMessage);
  if ((m = t.match(/^\/ask\s+(\S+)\s+([\s\S]+)$/i))) return askOnce(m[1], m[2].trim(), attachmentMessage);
  const low=t.toLowerCase().replaceAll('＠','@');
  const addressed=knownMembers.filter(m=>memberMentionNames(m).some(n=>low.includes('@'+n)));
  if ((addressed.some(m=>!cfg.members.includes(m)) ||
      (/@(?:chatgpt|gpt)\b/.test(low) && !memberById('GPT'))))
    return post('system','error','提及的成员尚未接入或不在本群，消息未转发。请查看「设置 → 服务连接」。');
  const mentioned=addressed.filter(m=>m.enabled && cfg.members.includes(m));
  if (addressed.length && !mentioned.length)
    return post('system','error','所提及的成员不在本群，消息未转发给其他成员。');
  // An in-flight project keeps its leader. For a fresh group message the switch
  // alone decides, before mentions, reply preferences or attachment handling.
  if (projectChatOpen()) return projectMessage(mentioned.length?mentioned:[memberById(state.leader)],t,attachmentMessage);
  if (flowRunning) return post('system','system',election.isActive()?'正在选举，请选定领导后再发送。':'当前请求尚未结束，请稍后重新发送。');
  if (electOnSend()) return startProject(t, projectTypeOf(t), attachmentMessage);
  if (mentioned.length) return talkTo(mentioned, t, attachmentMessage);
  return broadcast(t, attachmentMessage);
}

// ---------- HTTP ----------
function sendJson(res, obj, status) {
  res.writeHead(status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function sendText(res, text, status) {
  res.writeHead(status || 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.setEncoding('utf8');
    req.on('data', d => { buf += d; if (buf.length > (limit || 1e6)) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}
// Only display the explicitly supplied public facts for the exact selected model.
function publicModelProfile(member) {
  const label=modelLabel(member,effModel(member)), profiles=member.modelProfiles;
  if (!profiles || !label || !Object.hasOwn(profiles,label)) return undefined;
  const facts=profiles[label], clean={};
  for (const [name,maxLen] of [['developer',64],['parameters',64],['description',220]]) {
    if (typeof facts?.[name]==='string') clean[name]=facts[name].trim().slice(0,maxLen);
  }
  return clean;
}
function snapshot() {
  const now=new Date();
  const catalog=roster();
  return {
    memberCatalog:catalog, needsConnection:state.needsRoster===true&&!catalog.some(m=>!m.connection?.issue),
    kimiApproval:pendingKimi?.view||null, needsRoster:state.needsRoster===true, tools:{openscad:scadSnapshot()},
    election:election.info(),
    detailedReplies: state.detailedReplies, testMode: !!testOverrides, today: dailyCounts(),
    title: state.title || '', status: memberStatus, phase: state.phase, phaseLabel: phaseLabel(), halted: state.halted, haltReason: state.haltReason,
    project: state.project, round: state.round, leader: state.leader, scores: state.scores,
    performance: state.performance, metrics: state.metrics, fileDecisions: state.fileDecisions, tasks: currentTasks(), replying:[...projectReplies.keys()], mode: state.mode, workspace: state.workspace,
    ...deliverySnapshot(),
    members: cfg.members.map(m => {
      const radar=radarView(m,now);
      return { id:m.id, kind:m.kind, profile:publicModelProfile(m), enabled:m.enabled,
        connectionMode:links.info(m)?.mode, connectionIssue:links.info(m,true)?.issue,
        model:radar.model, effort:effEffort(m), contextK:radar.contextK, context:radar.scores.context,
        cost:radar.scores.cost, auto:!Object.keys(radar.manual).length, manual:radar.manual, radar };
    }),
    settings: visibleSettings(),
    projectTypes: Object.keys(cfg.projectTypes), lastId: state.nextId - 1, flowRunning,
    online: cfg.members.reduce((o, m) => { o[m.id] = m.enabled && isPresent(m); return o; }, {})
  };
}
function settingsSnapshot() {
  return {
    testMode: !!testOverrides, today: dailyCounts(), memberPresets: savedPresets(),
    flowRunning,
    members: cfg.members.map(m => {
      const model = effModel(m);
      const opts = modelOptions(m);
      return {
        id: m.id, kind: m.kind, enabled: m.enabled,
        model,
        modelLabel: modelLabel(m, model),
        suggestedTestModel: suggestedTestModel(m),
        modelOptions: opts,
        models: opts.map(o => o.value),
        effort: effEffort(m),
        ...(m.kind === 'codex' ? {
          regularEffort: settingsOf(m).effort || m.effort || 'low',
          persistentModels: opts.filter(o => supportsPersistent(m, o.value)).map(o => o.value)
        } : {}),
        connectionMode:links.info(m)?.mode, connectionIssue:links.info(m,true)?.issue,
        defaultModel:modelDefault(m)||(m.kind==='mcode'?MCODE_DEFAULT_MODEL:''),
        defaultEffort: m.effort || '',
        efforts: effortChoices(m,model),
        modelLocked: false
      };
    }),
    settings: visibleSettings()
  };
}
function renderText(fresh, since, as) {
  if (!fresh.length) return '没有新消息。下次读取继续用 since=' + since + '。\n';
  const reader = memberById(as);
  const lines = fresh.map(m => {
    const guidance = reader?.kind === 'self' && reader.id === m.to && m.type === 'mention' && typeof m.detailedReplies === 'boolean'
      ? '\n' + replyGuidance(m.detailedReplies) : '';
    return '#' + m.id + ' [' + (m.from === 'user' ? '你' : m.from) + (m.to && m.to !== 'all' ? '→' + m.to : '') + (m.type && m.type !== 'say' && m.type !== 'user' ? ' ' + m.type : '') + '] ' + m.text + guidance;
  });
  lines.push('（以上是编号 #' + fresh[0].id + '–#' + fresh[fresh.length - 1].id + ' 的新消息；下次读取请用 since=' + fresh[fresh.length - 1].id + '）');
  return lines.join('\n') + '\n';
}
function getMessages(u, res) {
  const as = u.searchParams.get('as');
  if (as) lastSeen[String(as).toLowerCase()] = Date.now();
  const since = parseInt(u.searchParams.get('since') || '0', 10) || 0;
  const tail = parseInt(u.searchParams.get('tail') || '0', 10) || 0;
  const wait = Math.min(parseInt(u.searchParams.get('wait') || '0', 10) || 0, 120);
  const format = u.searchParams.get('format') || 'json';
  const respond = fresh => {
    if (format === 'text') return sendText(res, renderText(fresh, since, as));
    sendJson(res, { messages: fresh, lastId: state.nextId - 1 });
  };
  let fresh = tail ? messages.slice(-tail) : messages.filter(m => m.id > since);
  if (fresh.length || wait <= 0) return respond(fresh);
  const w = { since, timer: null, done: respond };
  w.timer = setTimeout(() => {
    const i = httpWaiters.indexOf(w);
    if (i >= 0) httpWaiters.splice(i, 1);
    respond([]);
  }, wait * 1000);
  httpWaiters.push(w);
}
function bootstrapText(as) {
  const base = 'http://127.0.0.1:' + ((server.address() && server.address().port) || cfg.port);
  return [
    '你是多 AI 协作群聊的成员，名字叫「' + as + '」。',
    '群聊地址：' + base,
    '',
    '请用终端（pwsh 或 bash）按下面方式参与，全程不要修改群聊以外的任何文件：',
    '',
    '0) 先报到：按第 3 步发一条消息，内容写「' + as + ' 已上线」。',
    '1) 读新消息（最多等 50 秒，有新消息会立刻返回）：',
    '   curl.exe -s "' + base + '/api/messages?as=' + encodeURIComponent(as) + '&since=<上次读到的编号>&wait=50&format=text"',
    '   第一次用 since=0。',
    '2) 读到新消息后，如果有人 @' + as + ' 要你发言、投票、交付或验收，就按要求回复。',
    '3) 发消息（把要说的话写进一个文本文件 reply.txt，再发）：',
    '   curl.exe -s -X POST --data-binary "@reply.txt" "' + base + '/api/say?from=' + encodeURIComponent(as) + '&type=say"',
    '   type 可以是 say / vote / deliver / review。',
    '4) 发完回到第 1 步继续等。',
    '5) 读到【叫停】或【暂停】就立刻停手，只回一句"已停止"，然后继续等。',
    '',
    permText()
  ].join('\n');
}

// A newly installed app and the last-chat archive fallback start with an empty
// workspace. Only that unused workspace can receive a first, explicit roster.
async function finishFirstGroup(req,res) {
  const fail=(error,status=400)=>sendJson(res,{ok:false,error},status);
  if (req.headers['x-macs-tools']!=='1' || !(Number(req.headers['content-length'])>0 && Number(req.headers['content-length'])<=8192))
    return fail('请从新建群聊窗口选择成员。',403);
  let j;
  try { j=JSON.parse(await readBody(req)); } catch {}
  const members=j?.members, openscad=scad.settings(j?.openscad);
  if (!Array.isArray(members) || members.some(id=>!roster().some(m=>m.id===id&&!m.connection?.issue)) ||
      new Set(members).size!==members.length || typeof j.allowWrite!=='boolean' || !openscad ||
      (!members.length && (!openscad.enabled || openscad.policy==='deny'))) return fail('请选择可用成员或工具。');
  if (state.needsRoster!==true || state.groupMembers?.length!==0 || state.project || flowRunning || messages.length)
    return fail('该群聊已设置，请重新打开。',409);
  const prev={title:state.title,groupMembers:state.groupMembers,openscad:state.openscad,mode:state.mode,needsRoster:true};
  Object.assign(state,{title:String(j.title || '').trim().slice(0,80) || state.title,groupMembers:members,
    openscad,mode:j.allowWrite?'write':'read'});
  delete state.needsRoster;
  if (!saveState()) {
    Object.assign(state,prev);
    return fail('没有保存成功，请检查存储权限。',500);
  }
  cfg.members=knownMembers.filter(m=>m.enabled && members.includes(m.id));
  for (const m of cfg.members) setStatus(m.id,'idle','');
  return sendJson(res,{ok:true});
}

async function handle(req, res) {
  if (!channel || req.headers['x-macs-engine']!==channel) return sendJson(res,{},403);
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  if (req.method==='GET' && ['/tools.js','/tools.css' ,'/attachments.js','/attachments.css','/election.js','/election.css'].includes(p)) {
    res.writeHead(200, {'Content-Type':p.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8','Cache-Control':'no-store'});
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR,p.slice(1))));
  }
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  }
  if (req.method === 'GET' && p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && p === '/api/state') return sendJson(res, snapshot());
  if (req.method==='POST' && p==='/api/chats/setup') return finishFirstGroup(req,res);
  if (req.method==='POST' && state.needsRoster===true)
    return sendJson(res,{error:'请先选择参与群聊的成员或工具。',code:'NEEDS_ROSTER'},409);
  if (req.method==='POST' && p==='/api/tools/openscad') return scadApi(req,res);
  if (req.method==='POST' && p==='/api/kimi-approval') return answerKimi(req,res);
  if (req.method==='POST' && p==='/api/election') return electionApi(req,res);
  if (req.method === 'POST' && p === '/api/reply-style') {
    const body = await readBody(req);
    let detailedReplies;
    try { detailedReplies = JSON.parse(body)?.detailedReplies; } catch {}
    if (typeof detailedReplies !== 'boolean') return sendJson(res, { error: '回复模式必须是布尔值' }, 400);
    const previous = state.detailedReplies;
    state.detailedReplies = detailedReplies;
    if (previous !== detailedReplies && !saveState()) {
      state.detailedReplies = previous;
      return sendJson(res, { error: '无法保存，已保留原回复模式' }, 500);
    }
    return sendJson(res, { ok: true, detailedReplies });
  }
  if (req.method === 'GET' && p === '/api/settings') return sendJson(res, settingsSnapshot());
  if (req.method === 'POST' && p === '/api/settings') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    if (j?.action) return changeMemberPlan(j, res);
    if (testOverrides) return sendJson(res, { error: '请先结束低成本测试' }, 409);
    const mem = memberById(j?.member);
    if (!mem || mem.kind === 'self') return sendJson(res, { error: '没有这个成员' }, 400);
    const model = String(j.model == null ? '' : j.model).trim().slice(0, 200);
    const effort = String(j.effort == null ? '' : j.effort).trim().slice(0, 20);
    const allowedModels = modelOptions(mem).map(o => o.value);
    if (model && allowedModels.length && !allowedModels.includes(model)) return sendJson(res, { error: '不支持的模型' }, 400);
    const slot=links.setting(mem);
    const before = state.settings[slot];
    const cur = { ...before };
    if (effort === 'persistent') {
      if (!supportsPersistent(mem, model || modelDefault(mem))) return sendJson(res, { error: '此模型不支持持续模式' }, 400);
      cur.persistent = true;
    } else {
      if (effort && !effortChoices(mem,model || modelDefault(mem)).includes(effort)) return sendJson(res, { error: '不支持的思考强度' }, 400);
      delete cur.persistent;
      if (effort) cur.effort = effort; else delete cur.effort;
    }
    if (model) cur.model = model; else delete cur.model;
    if (cur.model || cur.effort || cur.persistent) state.settings[slot] = cur; else delete state.settings[slot];
    if (!saveState()) {
      if (before) state.settings[slot] = before; else delete state.settings[slot];
      return sendJson(res, { error: '无法保存，已保留原设置' }, 500);
    }
    return sendJson(res, { ok: true, member: mem.id, model: effModel(mem), effort: effEffort(mem), regularEffort: cur.effort || mem.effort });
  }
  if (req.method === 'POST' && p === '/api/capabilities') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const mem=memberById(j?.member);
    if (!mem) return sendJson(res,{error:'没有这个成员'},400);
    const result=modelRadar.save(radarIdentity(mem),j);
    return sendJson(res,result,result.code||200);
  }
  if (req.method === 'POST' && p === '/api/delivery/review') return reviewDelivery(req,res);
  if (req.method === 'POST' && p === '/api/tasks/review') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const task = (state.tasks || []).find(t => t.id === j.task);
    if (!task) return sendJson(res, { error: '没有这个任务' }, 404);
    const verdict = j.verdict === 'pass' ? 'pass' : j.verdict === 'reject' ? 'reject' : '';
    if (!verdict) return sendJson(res, { error: 'verdict 不合法' }, 400);
    task.userApproved = verdict === 'pass';
    task.userRejected = verdict === 'reject';
    if (verdict === 'reject') task.status = 'rejected';
    post('system', 'system', verdict === 'pass' ? '用户通过了任务 ' + task.id + ' 的交付。' : '用户打回了任务 ' + task.id + ' 的交付。');
    saveState();
    return sendJson(res, { ok: true, task: task.id, verdict: verdict });
  }
  if (req.method === 'POST' && p === '/api/file/review') {
    const body = await readBody(req);
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const rel = String(j.path || '');
    const verdict = j.verdict === 'pass' ? 'pass' : j.verdict === 'reject' ? 'reject' : '';
    if (!rel || !verdict) return sendJson(res, { error: 'path/verdict 不合法' }, 400);
    let root = '', target = '';
    try {
      root = fs.realpathSync(state.workspace);
      target = fs.realpathSync(path.resolve(root, rel));
    } catch (e) { return sendJson(res, { error: '文件不存在' }, 404); }
    if (target !== root && !target.startsWith(root + path.sep)) return sendJson(res, { error: '路径不合法' }, 403);
    state.fileDecisions[rel] = { verdict: verdict, at: Date.now() };
    post('system', 'system', verdict === 'pass' ? '用户通过了文件 ' + rel + ' 的交付。' : '用户打回了文件 ' + rel + ' 的交付。');
    saveState();
    return sendJson(res, { ok: true, path: rel, verdict: verdict });
  }
  if (req.method === 'GET' && p === '/api/file') {
    const rel = String(u.searchParams.get('path') || '');
    let root = '', target = '';
    try {
      root = fs.realpathSync(state.workspace);
      target = fs.realpathSync(path.resolve(root, rel));
    } catch (e) { res.writeHead(404); return res.end(); }
    if (target !== root && !target.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
    let st;
    try { st = fs.statSync(target); } catch (e) { res.writeHead(404); return res.end(); }
    if (!st.isFile()) { res.writeHead(404); return res.end(); }
    const version = u.searchParams.get('version');
    if (version && version !== deliveryVersion(deliveryScope(),rel,deliveryStat(st))) { res.writeHead(409); return res.end(); }
    const ext = path.extname(target).toLowerCase();
    const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.ts': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8', '.css': 'text/plain; charset=utf-8' }[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
    if (u.searchParams.get('download') === '1') {
      headers['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(target));
    }
    res.writeHead(200, headers);
    return res.end(fs.readFileSync(target));
  }
  if (req.method === 'GET' && p === '/api/messages') return getMessages(u, res);
  if (req.method === 'GET' && p === '/api/bootstrap') return sendText(res, bootstrapText(u.searchParams.get('as') || 'DSH'));
  if (req.method === 'POST' && p === '/api/say') {
    const body = await readBody(req);
    let from = u.searchParams.get('from'), type = u.searchParams.get('type') || 'say';
    let to = u.searchParams.get('to') || 'all', task = u.searchParams.get('task'), text = body;
    if ((req.headers['content-type'] || '').includes('application/json')) {
      try { const j = JSON.parse(body); from = j.from || from; type = j.type || type; to = j.to || to; task = j.task || task; text = j.text != null ? j.text : ''; } catch (e) {}
    }
    if (!from || !String(text).trim()) return sendJson(res, { error: 'from 和 text 不能为空' }, 400);
    if (Array.isArray(state.groupMembers) && !memberById(from)) return sendJson(res,{error:'该成员不在本群'},403);
    const msg = post(String(from).slice(0, 24), String(type).slice(0, 16), String(text).trim(), { to, task });
    return sendJson(res, { ok: true, id: msg.id });
  }
  if (req.method==='GET' && p.startsWith(chatFiles.route+'/')) {
    if (req.headers['sec-fetch-site']!=='same-origin' && req.headers['x-macs-files']!=='1')
      return sendJson(res,{error:'请从 MACS 打开附件。'},403);
    return chatFiles.serve(DATA_DIR,messages,u,res,sendJson);
  }
  if (req.method==='POST' && p===chatFiles.route) {
    let packet, msg;
    try {
      packet=await chatFiles.receive(req);
      const error=chatFiles.preflight(packet.text,{
        busy:(flowRunning && (!projectChatOpen() || state.halted)) || !!activeRevision, members:activeMembers(), known:knownMembers,
        byId:memberById, names:memberMentionNames, mentionOnly:!projectChatOpen() && !electOnSend() && cfg.plainRule==='mention-only', connected:checkConnections
      });
      if (error) return sendJson(res,{error},409);
      msg=chatFiles.commit(DATA_DIR,packet.files,attachments=>post('user','user',packet.text,{attachments}));
    } catch (e) { return sendJson(res,{error:e.status?e.message:'附件未发送，请重试。'},e.status||400); }
    const onlyRecipient=/^\/ask\s+\S+$/i.test(packet.text);
    handleUserCommand(onlyRecipient?packet.text+' '+chatFiles.hint:packet.text || chatFiles.hint,msg.id);
    return sendJson(res,{ok:true,id:msg.id});
  }
  if (req.method === 'POST' && p === '/api/user') {
    const body = await readBody(req);
    let text = '';
    try { text = String(JSON.parse(body).text || ''); } catch (e) {}
    if (!text.trim()) return sendJson(res, { error: 'text 不能为空' }, 400);
    const msg = post('user', 'user', text.trim());
    handleUserCommand(text);
    return sendJson(res, { ok: true, id: msg.id });
  }
  sendJson(res, { error: 'not found' }, 404);
}

process.on('exit',()=>invalidateScad('群聊已关闭。'));
process.on('exit', () => { for (const id of Object.keys(dshConns)) { try { dshConns[id].child.kill(); } catch (e) {} } });
loadAll();
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { try { sendJson(res, { error: String(e && e.message || e) }, 500); } catch (e2) {} });
});
server.on('error', e => {
  const url = 'http://127.0.0.1:' + cfg.port;
  if (e.code === 'EADDRINUSE') {
    http.get(url + '/api/state', r => {
      if (r.statusCode === 200) { console.log('群聊已经在运行了，直接打开 ' + url + ' 即可。'); process.exit(0); }
      console.log('端口 ' + cfg.port + ' 被别的程序占用，请改 config.json 里的 port。'); process.exit(1);
    }).on('error', () => { console.log('端口 ' + cfg.port + ' 被别的程序占用，请改 config.json 里的 port。'); process.exit(1); });
  } else { console.log('启动失败：' + e.message); process.exit(1); }
});
server.listen(cfg.port, '127.0.0.1', () => {
  const a = server.address();
  console.log('群聊已启动：http://127.0.0.1:' + (a && a.port ? a.port : cfg.port));
  console.log('按 Ctrl+C 结束。');
});
