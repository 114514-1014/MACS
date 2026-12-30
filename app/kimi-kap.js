'use strict';
// The distribution speaks KAP only to its own local Kimi Code CLI child.
const path = require('node:path');
const fs = require('node:fs');
async function connect(signal,cli) {
  if(!cli||!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(cli.origin))throw new Notice('Kimi Code CLI 本机地址无效。');
  const instances=[{origin:cli.origin}],token=cli.token;
  if (!token || /\s/.test(token)) throw new Notice('Kimi Code 本机连接凭据无效，请重新打开。');
  let code = 0;
  for (const {origin} of instances) {
    async function request(route, opts={}) {
      if (!/^\/[A-Za-z0-9]/.test(route)) throw new Error('无效的 KAP 路径');
      const headers = { authorization:'Bearer '+token, accept:opts.accept || 'application/json' };
      if (opts.body !== undefined) headers['content-type']='application/json';
      const response = await fetch(origin+route, {method:opts.method||'GET',redirect:'error',headers,
        signal:opts.signal||AbortSignal.timeout(8000),body:opts.body===undefined?undefined:JSON.stringify(opts.body)});
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error('Kimi Code 本机接口返回 HTTP '+response.status),{status:response.status});
      }
      if (opts.stream) return response.body;
      return opts.text ? response.text() : response.status===204 ? null : response.json();
    }
    try {
      const limit=AbortSignal.timeout(2200);
      const guide = await request('/api/v1/kap.md',{text:true,signal:signal?AbortSignal.any([signal,limit]):limit});
      if (/\bKAP\b|Kimi Agent Protocol/i.test(guide)) return {request,guide};
    } catch(e) { code = e.status || code; }
  }
  throw new Notice('无法连接 Kimi Code CLI'+(code?'（HTTP '+code+'）':'')+'，请检查客户端版本。');
}

const {randomUUID}=require('node:crypto');
const catalog=[
  ['kimi-k3.2-flash','Kimi K3.2 Flash',1024,['low','medium','high','xhigh','max']],
  ['kimi-k3.1-pro','Kimi K3.1 Pro',1024,['low','high','max']],
  ['kimi-k3','Kimi K3',1024,['low','high','max']],
  ['kimi-k2.7-code','Kimi K2.7 Code',256,[]],
  ['kimi-k2.6','Kimi K2.6',256,[]]
].map(([value,label,contextK,efforts])=>({value,label,contextK,efforts}));
const option=value=>catalog.find(o=>o.value===value);
class Notice extends Error {}
function problem(code=0) {
  const status=code>999?Math.floor(code/100):code;
  const reason={
    400:'请求参数不兼容，请检查服务连接和模型设置',
    401:'本机授权已失效，请重新打开服务连接',
    403:'本机操作未获授权，请在服务连接检查权限',
    404:'会话或接口已不可用，请检查服务连接，必要时发送 /newsession Kimi',
    409:'会话正忙，请等服务连接完成后再试',
    413:'附件或消息过大，请分开发送',429:'请求过于频繁，请稍后再试'
  }[status];
  return new Notice('Kimi Code '+(reason||'连接异常，请查看服务连接')+(code?'（'+code+'）':'')+'。');
}
async function api(signal,cli) {
  const {request}=await connect(signal,cli);
  return async function call(route,body,{method,cleanup=false,ms=12000}={}) {
    const deadline=AbortSignal.timeout(ms);
    const limited=!cleanup && signal ? AbortSignal.any([deadline,signal]) : deadline;
    let r;
    try {
      r=await request('/api/v1/'+route,{method:method||(body?'POST':'GET'),body,signal:limited});
    } catch (e) {
      if(deadline.aborted) throw new Notice('Kimi Code 本机响应超时，请检查服务连接。');
      throw problem(e.status);
    }
    if (r?.code!==0 || r.data==null) throw problem(Number(r?.code)||0);
    return r.data;
  };
}
const norm=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
async function workspace(call,root) {
  const {items}=await call('workspaces');
  const all=items.filter(x=>!x.host_id && x.root && norm(x.root)===norm(root));
  const match=all.find(x=>x.kind==='managed') || all[0];
  return match?{workspace_id:match.id}:{workspace_root:root};
}
function ensureOwn(s,root,owner,id) {
  if (!s || !/^[\w-]+$/.test(s.id) || s.id!==id || s.archived ||
      s.metadata?.macs_binding!==owner || !s.cwd || norm(s.cwd)!==norm(root))
    throw new Notice('Kimi Code 会话或工作区已变更，请发送 /newsession Kimi 后重试。');
  if (s.activity!=='idle' || (s.pending_interaction && s.pending_interaction!=='none'))
    throw problem(409);
}
// Only a private CLI with a verified workspace may skip the MACS dialog.
// Keep KAP in manual mode so it still asks before a write outside that workspace.
function routineEdit(request,root) {
  const input=request?.tool_input_display;
  if (!input || input.kind!=='file_io' || request.approval_detail) return false;
  const create=request.tool_name==='Write' && input.operation==='write' && typeof input.content==='string';
  const edit=request.tool_name==='Edit' && input.operation==='edit' && typeof input.before==='string' &&
    input.before.length && typeof input.after==='string' && input.after.trim().length;
  if ((!create && !edit) || typeof input.path!=='string' || typeof root!=='string') return false;
  try {
    const full=path.normalize(input.path), base=path.resolve(root);
    const verb=create?'Writing ':'Editing ';
    if (!/^[a-z]:\\/i.test(full) || !/^[a-z]:\\/i.test(base) || path.parse(base).root===base ||
        input.path.split(/[\\/]/).some(part=>part==='..' || part==='.') ||
        typeof request.action!=='string' || !request.action.startsWith(verb) ||
        path.normalize(request.action.slice(verb.length))!==full) return false;
    const relative=path.relative(base,full);
    if (!relative || path.isAbsolute(relative) || relative.startsWith('..')) return false;
    const parts=relative.split(path.sep);
    if (parts.some(n=>/^[. ]|[ .]$|[<>:"|?*\x00-\x1f]|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(n))) return false;
    // Scripts that run directly on Windows, credentials and control files need consent.
    if (/\.(?:exe|com|dll|sys|scr|bat|cmd|ps1|psm1|msi|vbs|wsf|hta|reg|url|lnk|key|pem|pfx|kdbx|env|p12|ppk|sh)$/i.test(full) ||
        /^(?:credentials|secrets?|id_(?:rsa|ed25519)|desktop\.ini|autorun\.inf|agents\.md|kimi\.md)(?:\.|$)/i.test(parts.at(-1))) return false;
    if (path.relative(base,fs.realpathSync.native(base))) return false;
    let current=base;
    for (const [i,part] of parts.entries()) {
      current=path.join(current,part);
      const stat=fs.lstatSync(current,{throwIfNoEntry:false});
      if (!stat) return create;
      if (stat.isSymbolicLink() || path.relative(current,fs.realpathSync.native(current))) return false;
      if (i===parts.length-1) return stat.isFile() && stat.nlink===1 && (create ? stat.size===0 : !!edit);
      if (!stat.isDirectory()) return false;
    }
  } catch { return false; }
  return false;
}

// Restrict the tool surface per prompt. Never grant unrelated approvals here.
// Private election requests cannot use tools, see conversation history or read files.
async function restrictions(call,id,isolated,readOnly) {
  const {tools}=await call('tools?session_id='+encodeURIComponent(id));
  if(!Array.isArray(tools))throw new Notice('Kimi Code 工具权限无法确认，本次没有发送。');
  const read=new Set(['Read','ReadMediaFile','Glob','Grep']);
  const blocked=new Set(['Agent','AgentSwarm','CreateGoal','SetGoalBudget','UpdateGoal',
    'CronCreate','CronDelete','CronList','ExitPlanMode']);
  return tools.filter(t=>isolated || (readOnly ? t.source!=='builtin'||!read.has(t.name)
    : blocked.has(t.name))).map(t=>t.name);
}
function finalReply(turns,pid) {
  const matching=turns.filter(t=>t.kind==='agent' && (t.prompt_ids?.includes(pid) ||
    t.items?.some(i=>i.type==='user_message'&&i.prompt_ids?.includes(pid))));
  const turn=matching.sort((a,b)=>b.ordinal-a.ordinal)[0];
  if (!turn || turn.status!=='ended') throw new Notice('未收到本次请求的完整回复，请在 Kimi Code 中查看。');
  if (turn.outcome!=='completed') throw new Notice(turn.outcome==='interrupted'?
    '本轮在 Kimi Code 中已中断。':'本轮未能完成，请在 Kimi Code 检查模型和服务状态。');
  const item=turn.items?.findLast(i=>i.type==='assistant_message' && typeof i.text==='string' && i.text.trim());
  if(!item) throw new Notice('Kimi Code 没有返回正文，请在服务连接查看。');
  return item.text.trim();
}
function contentFor(text,files,model) {
  const content=[{type:'text',text}];
  for (const f of files||[]) {
    if (!f.file || !f.size) continue;
    if (['image/jpeg','image/png','image/gif','image/webp'].includes(f.type) &&
        model.capabilities?.includes('image_in'))
      content.push({type:'image',source:{kind:'path',path:f.file},name:f.name});
    else content.push({type:'file',path:f.file,name:f.name,size:f.size});
  }
  return content;
}

async function run({model,effort,root,mode,isolated=false,projectReply=false,title,session,remember,prompt,files,
                    signal,timeoutMs=300000,cli,onApproval}) {
  const timeout=AbortSignal.timeout(timeoutMs);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
  let call,id,dir,owner,submitted=false,finished=false,created=false;
  const pid='macs-'+randomUUID();
  try {
    const opt=option(model)||(cli&&{value:model,label:model,efforts:[]});
    if (!opt || (opt.efforts.length?!opt.efforts.includes(effort):!!effort))
      throw new Notice('当前 Kimi 模型或思考档位不可用，请检查成员设置。');
    call=await api(stop,cli);
    const {items}=await call('models');
    const item=items.find(o=>o.provider==='macs'&&o.model==='macs/'+model);
    if(!item)throw new Notice('Kimi Code CLI 无法加载所选模型，请检查服务连接。');
    if(effort && !item.support_efforts?.includes(effort))
      throw new Notice('Kimi Code 未提供这个思考档位，请切换后再试。');
    const readOnly=isolated || mode!=='write';
    const agent_config={model:item.model,permission_mode:'manual',plan_mode:readOnly,
      swarm_mode:false,tower_mode:false,...(effort?{thinking:effort}:{})};
    if (!isolated && session?.id) {
      ({id,owner}=session);
      if (!/^[\w-]+$/.test(id) || typeof owner!=='string' || !owner)
        throw new Notice('请发送 /newsession Kimi 重新建立本群连接。');
      dir='sessions/'+id;
      ensureOwn(await call(dir),root,owner,id);
    } else {
      owner=randomUUID();
      const s=await call('sessions',{...await workspace(call,root),
        title:isolated?(projectReply?'MACS · 项目答复':'MACS · 独立评选'):'MACS · '+(title||'群聊').slice(0,48),
        metadata:{macs_binding:owner},agent_config});
      ensureOwn(s,root,owner,s.id);
      id=s.id; dir='sessions/'+id; created=true;
    }
    const {agent,session:verified}=await call(dir+'/profile',{agent_config});
    ensureOwn(verified,root,owner,id);
    if (agent?.missing_model || agent?.model!==item.model || agent.permission_mode!=='manual' ||
        agent.plan_mode!==readOnly || agent.swarm_mode || agent.tower_mode ||
        (effort && agent.thinking!==effort))
      throw new Notice('Kimi Code 实际模型、思考强度或权限与所选项不一致，已停止发送。');
    const disabled_tools=await restrictions(call,id,isolated,readOnly);
    const content=contentFor(prompt,isolated&&!projectReply?[]:files,item);
    stop.throwIfAborted();
    if (!isolated) remember?.({id,owner});
    submitted=true;
    // A single idempotent submission. Never retry a paid prompt on a different model.
    const ack=await call(dir+'/prompts/'+pid,{content,disabled_tools,delivery:'queue'},
      {method:'PUT',ms:45000});
    if (ack.prompt_id!==pid || !ack.submitted || ack.aborted ||
        (ack.status && ack.status!=='queued')) throw new Notice('Kimi Code 未确认接收本轮请求。');
    while(true) {
      const r=await call(dir+':wait',{timeout_ms:1800});
      if(r.pending_interactions?.length) {
        if(isolated || readOnly) throw new Notice('Kimi Code 请求额外权限，本轮已取消。');
          const interaction=r.pending_interactions[0];
          const iid=interaction.interaction_id;
          if(interaction.kind!=='approval'||!iid||!onApproval)throw new Notice('Kimi Code 需要补充信息，请在群聊里说明后重试。');
          stop.throwIfAborted();
          const accepted=await onApproval(interaction.request,stop,routineEdit(interaction.request,root));
          stop.throwIfAborted();
          await call(dir+'/interactions/'+encodeURIComponent(iid),{kind:'approval',decision:accepted?'approved':'rejected'});
          continue;
      }
      if (r.timed_out || r.session?.activity==='turn') continue;
      finished=true;
      const {turns}=await call(dir+'/agents/main/turns?page_size=8');
      return finalReply(turns,pid);
    }
  } catch(e) {
    if(signal?.aborted) throw Object.assign(new Error('已停止 Kimi 本轮请求'),{name:'Abort'});
    if(cli&&timeout.aborted)throw new Notice('Kimi Code CLI 请求超时。');
    if(e instanceof Notice)throw e;
    throw new Notice('Kimi Code CLI 请求失败，请检查服务地址、密钥和模型权限。');
  } finally {
    // Prompt-specific cancellation never issues :cancel on unrelated sessions.
    const clean={cleanup:true,ms:3500};
    if(submitted && !finished)
      await call(dir+'/prompts/'+pid+':abort',{},clean).catch(()=>{});
    if(created && (isolated || !submitted))
      await call('sessions:archive',{ids:[id]},clean).catch(()=>{});
  }
}
module.exports={connect,catalog,option,run};
