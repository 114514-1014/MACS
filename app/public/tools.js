'use strict';
// Independent local tools use the same group context, preferences and delivery desk as chat.
window.MacsTools=(()=>{
  let dialog=null, groupKey='', requestKey='', prefKey='', prefBusy=false;
  const tool=()=>st.tools?.openscad;
  const people=()=> (st.members || []).filter(m=>m.enabled!==false && m.kind!=='self');
  const policies=()=>[['ask',T('调用前确认','Ask before use')],['allow',T('自由调用','Allow')],['deny',T('不允许使用','Block')]];
  const policyName=id=>policies().find(([key])=>key===id)?.[1];
  const policyHint=id=>({
    ask:T('每次运行前，先在聊天区核对源码和写入位置。','Check the source and output folder in chat before each run.'),
    allow:T('本群成员和你可直接生成文件，不再单次询问。','You and the members of this chat can create files without a prompt.'),
    deny:T('暂停所有建模调用，已交付的文件仍可查看。','Blocks modeling for everyone. Existing files remain available.')
  })[id];
  const byId=(el,id)=>{el.id=id;return el;};
  const label=(el,title)=>{el.title=title;el.setAttribute('aria-label',title);return el;};
  function btn(text,click,cls='mtButton',key) {
    const el=node('button',cls);el.type='button';
    if(key) el.append(icon(key));
    if(text) el.append(node('span','',text));
    el.onclick=click;return el;
  }
  function select(items,value,name) {
    const el=node('select');
    for(const [k,v] of items) el.append(new Option(v,k));
    el.value=value;el.setAttribute('aria-label',name);
    return el;
  }
  function field(title,input,hint) {
    const el=node('label','mtField');el.append(node('span','',title),input);
    if(hint) el.append(node('small','',hint));
    return el;
  }
  function check(id,checked,text,hint,key) {
    const row=node('label','mtCheck'), input=byId(node('input'),id), info=node('span');
    input.type='checkbox';input.checked=checked;info.append(node('span','',text));
    if(hint) info.append(node('small','',hint));
    if(key)row.append(icon(key));
    row.append(info,input);return row;
  }
  const context=()=>({chat:chatId,scope:st.deliveryScope,epoch:tool()?.epoch});
  async function api(change,ctx=context()) {
    if (ctx.chat!==chatId) throw Error(T('群聊已切换。','The chat has changed.'));
    const res=await fetch(q('/api/tools/openscad'),{method:'POST',
      headers:{'Content-Type':'application/json','X-MACS-Tools':'1'},body:JSON.stringify({scope:ctx.scope,epoch:ctx.epoch,...change})});
    const j=await res.json();
    if (!res.ok || !j.ok) throw Error(j.error || T('操作失败，请重试。','Could not complete the request.'));
    if(ctx.chat===chatId) {
      lastAppliedState=++stateSequence;
      if (j.tool && st.tools) st.tools.openscad=j.tool;
      await loadState();void poll();
    }
    return j;
  }
  function show(title,subtitle,style='') {
    if(dialog?.open) dialog.close();
    avatarSettings.close();closeChatMenu();closeTools();
    const modal=dialog=node('dialog','macsToolDialog '+style), head=node('div','mtHead');
    modal.setAttribute('aria-labelledby','mtTitle');
    const titles=node('div');
    titles.append(byId(node('h2','',title),'mtTitle'));
    if(subtitle)titles.append(node('p','mtHint',subtitle));
    head.append(titles,label(btn(null,()=>modal.close(),'plain iconOnly','cross'),tr('关闭')));
    const body=node('div','mtBody'), actions=node('div','mtFoot'), error=node('div','mtError');
    error.hidden=true;error.setAttribute('role','alert');
    const report=message=>{error.textContent=message;error.hidden=!message;};
    modal.append(head,body,error,actions);
    modal.onclose=()=>{if(dialog===modal)dialog=null;modal.remove();};
    modal.oncancel=e=>{if(modal.hasAttribute('aria-busy'))e.preventDefault();};
    const open=focus=>{document.body.append(modal);modal.showModal();focus?.focus({preventScroll:true});};
    const guard=async fn=>{
      if (modal.hasAttribute('aria-busy')) return;
      report('');modal.setAttribute('aria-busy','true');
      const active=document.activeElement;
      const controls=[...modal.querySelectorAll('input:enabled,select:enabled,button:enabled,textarea:enabled')];
      for(const el of controls) el.disabled=true;
      try {await fn();}
      catch(e){report(e.message || T('请稍后重试。','Please try again.'));}
      finally {
        modal.removeAttribute('aria-busy');
        for(const el of controls)el.disabled=false;
        if(modal.open)active?.focus({preventScroll:true});
      }
    };
    return {modal,body,actions,report,open,guard};
  }
  const cancel=modal=>btn(tr('取消'),()=>modal.close(),'mtButton ghost');

  // Use published figures only for exact catalog labels. Provider aliases may change versions.
  const parameterFigures={
    // https://api-docs.deepseek.com/news/news260910/
    'dsh:deepseek-v4.1-flash':['552B','输入激活 8B · 输出 16B','8B input · 16B output active'],
    // https://api-docs.deepseek.com/news/news260424/
    'dsh:deepseek-v4-pro':['1.6T','激活 49B','49B active'],
    'dsh:deepseek-v4-flash':['284B','激活 13B','13B active'],
    // https://www.minimax.io/ (MiniMax M4)
    'mcode:minimax-m4':['2.74T','激活 66B','66B active']
  };
  function profile(m,box) {
    const model=modelName(m), flash=/flash/i.test(model);
    const figure=!m.profile?.parameters && parameterFigures[m.kind+':'+String(m.model||'').trim().toLowerCase()];
    const info=m.connectionMode==='custom'?[T('由服务商提供','Provider supplied'),T('通过自定义接口接入。模型能力、用量和计费请以当前服务商为准。','Connected via a custom API. Check its provider for model capabilities, usage and pricing.')]:{
      GPT:['OpenAI',T('ChatGPT 通过 Codex 接入 OpenAI 模型，可阅读代码、梳理方案和修改项目文件。','ChatGPT uses OpenAI models through Codex for code review, planning and project edits.')],
      DSH:[T('深度求索 · DeepSeek','DeepSeek'),flash
        ?T('DeepSeek 的 Flash 系列侧重快速响应，适合随手提问、整理信息和多轮调试。','The Flash family prioritizes responsiveness for questions, summaries and iterative debugging.')
        :T('DeepSeek 系列模型，通过 DeepSeek Harness 参与推理、代码分析与方案复核。','A DeepSeek model connected via DeepSeek Harness for reasoning, code analysis and review.')],
      Kimi:[T('月之暗面 · Moonshot AI','Moonshot AI'),T('通过 Kimi Code CLI 使用月之暗面的 API，参与群聊、文件审阅与项目协作。','Uses the Moonshot API via Kimi Code CLI for chat, file review and projects.')],
      MiniMax:[T('稀宇科技 · MiniMax','MiniMax'),flash
        ?T('MiniMax 的 Flash 系列适合快速处理小任务，例如定位报错和整理变更。','The MiniMax Flash family suits quick tasks like triaging errors and summarizing changes.')
        :T('MiniMax 系列模型，通过 MiniMax Code 处理编程任务，可参与文件修改和结果检查。','A MiniMax model connected via MiniMax Code for coding, file edits and verification.')]
    }[m.id] || [T('自定义接入','Custom provider'),T('此成员由本机配置提供，能力和用量取决于当前服务。','Capabilities and usage depend on the configured service.')];
    const head=node('div','mtBioTitle');
    head.append(node('h3','',T('模型介绍','About this model')),node('span','',model));
    const facts=node('dl');
    for (const [title,value,detail] of [
      [T('研发方','Developer'),m.profile?.developer || info[0]],
      [T('参数量','Parameters'),m.profile?.parameters || figure?.[0] || T('暂无可核实数据','No verified figure'),figure && T(figure[1],figure[2])],
      [T('接入方式','Connection'),clientLabel(m)]
    ]) {
      const item=node('div');
      const dd=node('dd','',value);
      if(detail)dd.append(node('small','',detail));
      item.append(node('dt','',title),dd);facts.append(item);
    }
    box.replaceChildren(head,node('p','',m.profile?.description || info[1]),facts);
  }
  let openingGroup=false;
  async function createGroup() {
    if(openingGroup||document.querySelector('dialog.mtCreate'))return;
    const requested=chatId;
    openingGroup=true;
    try{await loadState();}finally{openingGroup=false;}
    if(requested!==chatId||settingsOpen||document.querySelector('dialog[open]'))return;
    if(!Array.isArray(st.memberCatalog)) {prefToast('群聊尚未加载，请稍后重试','Wait for the chat to load first.');return;}
    const {modal,body,actions,open,guard}=show(tr('新建群聊'),T('选择参与这次协作的成员和工具。','Choose the members and tools for this chat.'),'mtCreate');
    const title=byId(node('input'),'mtChatName');title.type='text';title.maxLength=80;title.placeholder=T('群聊名称（可选）','Chat name (optional)');
    title.setAttribute('aria-label',title.placeholder);body.append(title);
    const row=node('div','mtSectionTitle'),list=node('div','mtMembers');
    const toggle=btn('',()=>{const all=inputs.every(i=>i.disabled||i.checked);for(const i of inputs)if(!i.disabled)i.checked=!all;syncForm();},'mtTextButton');
    const manage=btn(T('服务连接','Connections'),async()=>{
      const first=st.memberCatalog.find(m=>m.connection?.issue);
      await window.MacsClients.open(first?.kind);
      if(!modal.open||owner!==chatId)return;
      await loadState();
      if(modal.open&&owner===chatId)refreshRoster();
    },'mtTextButton csManage');
    manage.hidden=!window.MacsClients;
    const inputs=[];
    const pending=st.needsRoster===true?chatId:'';
    const owner=chatId;
    for (const m of st.memberCatalog) {
      const item=check('mtM'+inputs.length,false,nameOf(m.id)),pic=avatarSrc(m.id);
      const input=item.querySelector('input');
      if(pic) {const img=node('img');img.src=pic;img.alt='';img.onerror=()=>img.remove();item.prepend(img);}
      input.value=m.id;inputs.push(input);list.append(item);
    }
    function refreshRoster(){
      for(const input of inputs){
        const m=st.memberCatalog.find(m=>m.id===input.value);
        input.disabled=!m||!!m.connection?.issue;
        if(input.disabled)input.checked=false;
        const label=input.parentElement.querySelector('span');
        label.querySelector('small')?.remove();
        if(input.disabled)label.append(node('small','',m?.connection?.issue==='setup'?T('尚未接入','Not connected'):T('请检查服务连接','Check connection')));
      }
      toggle.hidden=!inputs.some(i=>!i.disabled);syncForm();
    }
    row.append(node('strong','',T('AI 成员','AI members')),manage,toggle);
    const scad=check('mtAttach',false,'OpenSCAD',T('参数化建模 · 本机运行 · 免费','Parametric 3D · Local · Free'),'cube');
    const controls=node('div','mtBlock');
    const policy=byId(select(policies(),'ask',T('调用权限','Permission')),'mtChatPolicy');
    const settings=node('div','mtInline');
    settings.append(node('span','',T('调用权限','Permission')),policy);
    controls.append(scad,settings);
    const write=check('mtNewWrite',false,T('允许在新工作区内修改','Allow changes in the new workspace'),T('仅影响新群聊。生成文件需要这项权限。','Only for this chat. Required to generate files.'));
    const help=node('small','mtHint');
    const submit=byId(btn(tr('创建群聊'),()=>guard(async()=>{
      if (owner!==chatId) throw Error(T('群聊已切换，请重新打开。','The chat has changed. Please reopen.'));
      const enabled=$('mtAttach').checked;
      await newChat({title:title.value,members:inputs.filter(i=>i.checked).map(i=>i.value),allowWrite:$('mtNewWrite').checked,
        openscad:{enabled,policy:enabled?policy.value:'ask',facets:48}},pending);
      if(modal.open)modal.close();
    }),'mtButton main'),'mtCreate');
    submit.querySelector('span').textContent=T('创建群聊','Create chat');
    function syncForm() {
      const has=inputs.some(i=>i.checked),enabled=scad.querySelector('input').checked;
      toggle.textContent=inputs.every(i=>i.disabled||i.checked)?T('清空选择','Clear all'):T('全选','Select all');
      settings.hidden=!enabled;
      submit.disabled=!has && (!enabled || policy.value==='deny');
      help.textContent=submit.disabled?T('请至少选择一位成员或一项可用工具。','Select a member or an available tool.')
        :!has?T('仅工具群 · 不会调用 AI','Tools only · No AI calls')
        :T('已选 '+inputs.filter(i=>i.checked).length+' 位成员',inputs.filter(i=>i.checked).length+' selected')+(enabled?T(' · 1 项工具',' · 1 tool'):'');
    }
    body.append(row,list,node('strong','mtSectionTitle',T('工具','Tools')),controls,write);
    body.onchange=syncForm;actions.append(help,cancel(modal),submit);
    title.onkeydown=e=>{if(e.key==='Enter' && !e.isComposing)submit.click();};refreshRoster();open(title);
  }

  function preferences() {
    const current=tool(), base=$('prefExtras');base.replaceChildren();
    prefKey=preferenceKey();
    if (st.needsRoster) {
      base.append(node('p','prefEmpty',T('先选择这个群聊的成员或工具。','Choose members or tools for this chat first.')),
        prefButton(T('选择成员和工具','Choose members and tools'),()=>{closeSettings();createGroup();}));
      return;
    }
    if (!current) {base.append(node('p','prefEmpty',T('请等待群聊加载，或完全退出后重新打开 MACS。','Wait for the chat or restart MACS.')));return;}
    const ctx=context();
    const run=prefButton(T('开始建模','New model'),()=>{closeSettings();wizard();});
    const title=node('div','mtToolTitle'), copy=node('div');
    title.append(icon('cube'),copy,run);
    copy.append(node('h2','','OpenSCAD'),node('p','',T('本地工具 · 参数化三维建模','Local tool · Parametric 3D modeling')));
    base.append(title);
    const control=prefGroup(base,T('本群使用','For this chat'));
    const enabled=byId(prefButton(null,null,'prefSwitch'),'mtEnable');
    enabled.setAttribute('role','switch');enabled.setAttribute('aria-label',T('在本群启用','Enable in this chat'));
    enabled.setAttribute('aria-checked',String(current.enabled));
    const permission=byId(select(policies(),current.policy,T('调用权限','Permission')),'mtPolicy');
    const facets=byId(select([[24,T('草稿 · 24 段','Draft · 24')],[48,T('标准 · 48 段','Standard · 48')],[96,T('精细 · 96 段','Fine · 96')]],current.facets,T('曲面精度','Resolution')),'mtFacets');
    const retry=byId(prefButton(T('重新检测','Detect again'),()=>update({action:'detect'},retry)),'mtDetect');
    const save=el=>update({action:'configure',settings:{enabled:enabled.getAttribute('aria-checked')==='true',policy:permission.value,facets:Number(facets.value)}},el);
    async function update(change,el) {
      if(prefBusy)return;
      const oldTop=$('settingsPage').scrollTop;
      prefBusy=true;
      for(const b of [enabled,permission,facets,retry,run])b.disabled=true;
      try {
        const result=await api(change,ctx);
        if (ctx.chat===chatId && change.action==='detect') {
          if (result.tool.detected)prefToast('已找到 OpenSCAD','OpenSCAD found');
          else prefToast('未找到 OpenSCAD','OpenSCAD was not found');
        }
      } catch(e) {if (ctx.chat===chatId)prefToast(e.message,e.message);}
      finally {
        prefBusy=false;
        if(settingsOpen && prefView.page==='tools' && !$('prefSearch').value && ctx.chat===chatId) {
          preferences();$('settingsPage').scrollTop=oldTop;$(el.id)?.focus({preventScroll:true});
        }
      }
    }
    enabled.onclick=()=>{enabled.setAttribute('aria-checked',String(!current.enabled));save(enabled);};
    permission.onchange=()=>save(permission);facets.onchange=()=>save(facets);
    prefRow(control,T('在本群启用','Enable in this chat'),T('启用后可直接 @OpenSCAD，也可由成员按需调用。','Use @OpenSCAD directly or let members request it.'),enabled);
    prefRow(control,T('调用权限','Permission'),policyHint(current.policy),prefSelect(permission));
    prefRow(control,T('曲面精度','Resolution'),T('默认圆周分段数。分段越多，曲面越平滑，计算时间越长。','More segments make curves smoother and take longer to render.'),prefSelect(facets));
    const local=prefGroup(base,T('本机环境','On this device'));
    const path=current.file || T('安装 OpenSCAD 后重新检测。便携版可设置 MACS_OPENSCAD 为程序的绝对路径，再重启 MACS。','Install OpenSCAD and try again. For portable builds, set MACS_OPENSCAD to the full program path and restart MACS.');
    const location=prefRow(local,current.detected?T('已找到 OpenSCAD','OpenSCAD detected'):T('未找到 OpenSCAD','OpenSCAD not found'),path,retry);
    location.classList.add('mtPath');location.title=path;
    const about=prefGroup(base,T('工具介绍','About this tool'));
    const info=node('div','mtAbout');
    info.append(node('p','',T('OpenSCAD 是由开源社区维护的三维建模软件。用尺寸和几何运算描述零件，适合安装板、垫圈、支架等结构件。','OpenSCAD is a community-maintained open-source 3D modeler. It uses dimensions and geometric operations to describe parts such as plates, spacers and brackets.')),
      node('p','',T('模板和源码在本机运行，免费生成可编辑的 SCAD 和可预览的 STL。用自然语言请成员设计时，可能产生该成员的模型费用。','Templates and source run locally for free. They create editable SCAD and previewable STL files. Asking a member to design a part may incur model charges.')));
    about.append(info);run.disabled=!current.enabled || current.policy==='deny' || !current.detected;
    if(current.job) control.append(node('p','prefHelp',T('更改设置会取消当前建模请求。','Changing these settings cancels the current job.')));
  }
  function preferenceKey(){const t=tool();return JSON.stringify([chatId,uiLanguage,t?.epoch,t?.file,t?.job?.id,st.deliveryScope]);}

  const templates=()=>({
    plate:{name:T('四孔安装板','Mounting plate'),defaults:[70,45,3,3.2,5],
      labels:[T('长度','Length'),T('宽度','Width'),T('厚度','Thickness'),T('孔径','Bore'),T('孔心距边','Edge offset')]},
    spacer:{name:T('空心垫柱','Spacer'),defaults:[12,5,8],labels:[T('外径','Outside diameter'),T('内径','Inside diameter'),T('高度','Height')]}
  });
  function makeSource(type,dims) {
    const [a,b,c,d,e]=dims;
    if(dims.some(v=>!Number.isFinite(v)||v<0.1||v>5000))
      throw Error(T('尺寸应在 0.1 到 5000 mm 之间。','Use dimensions between 0.1 and 5000 mm.'));
    const head='// MACS '+type+' '+dims.join(' ')+'\n';
    if(type==='plate') {
      if (e<=d/2 || 2*e+d>=Math.min(a,b)) throw Error(T('孔位超出板边或发生重叠，请调整孔径和边距。','Holes overlap or cross the edge. Adjust bore and offset.'));
      return head+`L = ${a};
W = ${b};
H = ${c};
bore = ${d};
edge = ${e};
difference() {
  cube([L, W, H]);
  for (x = [edge, L - edge], y = [edge, W - edge])
    translate([x, y, -0.1])
      cylinder(d = bore, h = H + 0.2);
}`;
    }
    if (a<=b) throw Error(T('外径要大于内径。','Outside diameter must be larger.'));
    return head+`outer = ${a};
inner = ${b};
H = ${c};
difference() {
  cylinder(d = outer, h = H);
  translate([0, 0, -0.1])
    cylinder(d = inner, h = H + 0.2);
}`;
  }
  function readTemplate(source) {
    const clean=source.trim().replace(/^\$fn = (24|48|96);\s*/,'');
    const m=clean.match(/^\/\/ MACS (plate|spacer) ([\d. ]+)\n/);
    if(!m)return null;
    const dims=m[2].split(' ').map(Number);
    if (dims.length!==templates()[m[1]].labels.length) return null;
    try {return makeSource(m[1],dims)===clean ? {type:m[1],dims} : null;} catch{return null;}
  }
  function schema(canvas,type,dims) {
    const ctx=canvas.getContext('2d'), [a,b,c,d,e]=dims;
    const color=getComputedStyle(canvas);
    ctx.clearRect(0,0,canvas.width,canvas.height);ctx.save();ctx.scale(2,2);ctx.translate(116,74);
    const w=type==='plate'?b:a,scale=Math.min(162/a,96/w);
    ctx.scale(scale,scale);
    ctx.beginPath();
    if(type==='plate') {
      ctx.rect(-a/2,-b/2,a,b);
      for(const x of [e-a/2,a/2-e])for(const y of [e-b/2,b/2-e]){
        ctx.moveTo(x+d/2,y);ctx.arc(x,y,d/2,0,2*Math.PI);
      }
    }else{
      ctx.arc(0,0,a/2,0,2*Math.PI);
      ctx.moveTo(b/2,0);ctx.arc(0,0,b/2,0,2*Math.PI);
    }
    ctx.lineWidth=1.2/scale;ctx.strokeStyle=color.color;
    ctx.fillStyle=color.color;ctx.globalAlpha=.12;ctx.fill('evenodd');
    ctx.globalAlpha=1;ctx.stroke();
    ctx.lineWidth=.65/scale;ctx.setLineDash([5/scale,3/scale]);
    ctx.globalAlpha=.48;ctx.beginPath();
    ctx.moveTo(-a/2-9/scale,0);ctx.lineTo(a/2+9/scale,0);
    ctx.moveTo(0,-w/2-9/scale);ctx.lineTo(0,w/2+9/scale);ctx.stroke();
    ctx.restore();
  }
  function fromChat(text) {
    if(/^\/(?![/*])/.test(text))return false;
    const at=!/^(?:\/\/|\/\*|```)/.test(text) && text.match(/^[^@＠\r\n]*?(?<![a-z0-9_.+-])[@＠]openscad(?![a-z0-9_.])[\s:：,，]*/i);
    if(!at && (!tool()?.enabled || st.members?.length))return false;
    const raw=at?(at[0].split(/[@＠]/)[0]+text.slice(at[0].length)).trim():text;
    const code=raw.match(/^```(?:scad|openscad|macs-openscad)?\s*\n([\s\S]+?)\n```$/i)?.[1] ||
      (/^(?:\/\/|\/\*|\$[a-z]+\s*=|[a-z_]\w*\s*[(=]|(?:module|function|include|use)\s+)/i.test(raw)?raw:'');
    const preset=raw.match(/^(四孔安装板|安装板|plate|垫柱|空心垫柱|spacer)\s*([\d.x×*，,\s]+)?(?:mm|毫米)?$/i);
    let presetData=null;
    if (preset) {
      const type=/柱|spacer/i.test(preset[1])?'spacer':'plate';
      const dims=templates()[type].defaults.slice();
      const values=preset[2]?.trim().split(/[x×*，,\s]+/i).map(Number) || [];
      if(values.length<=dims.length) {dims.splice(0,values.length,...values);presetData={type,dims};}
    }
    wizard({source:code,goal:code||presetData?'':raw,presetData,draft:text});
    return true;
  }
  async function revise(f) {
    const ctx=context();
    try {
      const source=st.deliveries.find(x=>x.path===f.tool.source && x.version===f.tool.sourceVersion);
      if(!source)throw Error();
      const r=await fetch(deliveryURL(source),{cache:'no-store'});
      if(!r.ok || source.size>48000)throw Error();
      const text=await r.text();
      if (ctx.chat===chatId && ctx.scope===st.deliveryScope && currentFile?.version===f.version)
        wizard({source:text,revision:f});
    } catch{deskNotice(T('原始源码已变更或不可用，请重新核对。','Original source changed or is unavailable.'));}
  }
  function wizard({source='',goal='',revision=null,presetData=null,draft=''}={}) {
    const t=tool();
    if (!t?.enabled || !t.detected || t.policy==='deny') {
      openSettings('tools');
      if (t?.policy==='deny') prefToast('本群已禁止使用 OpenSCAD','OpenSCAD is blocked in this chat.');
      else if (!t?.enabled)prefToast('请先在本群启用 OpenSCAD','Enable OpenSCAD in this chat first.');
      else prefToast('请先检测本机程序','Detect OpenSCAD first.');
      return;
    }
    const ctx=context(), options=templates();
    const restored=presetData || readTemplate(source);
    let type=restored?.type || 'plate';
    if(restored)options[type].defaults=restored.dims;
    const ai=people(), allowAI=!revision && !!ai.length;
    let mode=source && !restored?'code':goal && allowAI?'design':'preset';
    const {modal,body,actions,report,open,guard}=show(revision?T('调整模型','Revise model'):'OpenSCAD',
      T('本机建模','Local 3D')+'  ·  '+policyName(t.policy)+'  ·  '+(st.title || tr('新群聊')),'mtWizard');
    const tabs=node('div','mtTabs'), content=node('div','mtContent'), note=node('p','mtHint');
    const name=byId(node('input'),'mtModelName');name.type='text';name.maxLength=42;
    name.value=revision?revision.tool.source.slice(0,-5):mode==='preset'?options[type].name:T('模型','Model');
    const modelField=field(T('文件名','File name'),name);modelField.classList.add('mtName');
    const code=byId(node('textarea'),'mtCode');code.value=source;code.spellcheck=false;code.autocomplete='off';code.maxLength=48000;
    const instruction=byId(node('textarea'),'mtGoal');instruction.maxLength=4000;instruction.value=goal;
    instruction.placeholder=T('例如，设计一个 80 × 50 × 3 mm 的圆角底座，四角开直径 3.2 mm 的通孔。','Describe dimensions, geometry and hole positions.');
    const member=byId(select([['',T('请选择成员','Choose a member')],...ai.map(m=>[m.id,nameOf(m.id)])],'',T('负责设计','Designer')),'mtDesigner');
    const action=byId(btn('',()=>guard(submit),'mtButton main'),'mtRun');
    const foot=node('div','mtHint');
    const submitText=()=>mode==='design'?T('发送给成员','Send to member'):t.policy==='ask'?T('提交确认','Review request'):T('生成文件','Generate');
    if(revision) {
      const d=revision.decision;
      const hint=node('div','mtFeedback');
      hint.append(node('strong','',revision.path));
      for(const v of [d.issue,d.wish])if(v)hint.append(node('p','',v));
      hint.append(node('small','',T('保留原文件，改动将作为新版本提交。','The original will be kept. Changes create a new version.')));
      body.append(hint);
    } else if(goal && !allowAI)body.append(node('div','mtFeedback',T('本群仅使用工具。请根据需求调整模板，或粘贴独立源码。','Tools only. Set dimensions or paste standalone source.')+'  “'+goal.slice(0,140)+'”'));
    body.append(tabs,content,modelField,note);
    actions.append(foot,cancel(modal),action);
    const modes=[['preset',T('参数模板','Templates')],['code',T('SCAD 源码','SCAD source')]];
    if(allowAI)modes.push(['design',T('请成员设计','Ask a member')]);
    const values=Object.fromEntries(Object.entries(options).map(([k,v])=>[k,v.defaults.slice()]));
    let lastGenerated=restored?source:'', validPreset=true;
    function updateRun() {
      action.disabled=st.mode!=='write' || (mode==='preset' && !validPreset);
    }
    for(const input of [member,instruction,code,name]) input.oninput=()=>report('');
    for (const [key,title] of modes){
      const b=btn(title,()=>{
        if(key==='code' && mode==='preset' && (!code.value.trim() || code.value===lastGenerated)) {
          try {code.value=lastGenerated=makeSource(type,values[type]);}catch(e){report(e.message);return;}
        }
        if(key==='preset' && name.value===T('模型','Model')) name.value=options[type].name;
        mode=key;draw();
      },'mtTab');
      b.dataset.mode=key;tabs.append(b);
    }
    function drawPreset() {
      const pick=byId(select(Object.entries(options).map(([k,v])=>[k,v.name]),type,T('选择模板','Template')),'mtTemplate');
      pick.onchange=()=>{
        if(name.value===options[type].name)name.value=options[pick.value].name;
        type=pick.value;draw();
      };
      const line=node('div','mtInline');line.append(pick,node('span','mtHint',T('单位　mm','Units　mm')));
      const visual=node('div','mtVisual'), panel=node('div','mtDiagram'), fields=node('div','mtNumbers');
      const canvas=node('canvas');canvas.width=464;canvas.height=296;
      const caption=node('small');panel.append(canvas,caption);
      const refresh=()=>{
        try {
          const vals=values[type];makeSource(type,vals);schema(canvas,type,vals);
          caption.textContent=type==='plate'?vals.slice(0,3).join(' × ')+' mm':'Ø '+vals[0]+' / '+vals[1]+' × '+vals[2]+' mm';
          report(''); validPreset=true;
        } catch(e) {
          canvas.getContext('2d').clearRect(0,0,464,296);caption.textContent=T('请调整尺寸','Adjust dimensions');
          report(e.message);validPreset=false;
        }
        updateRun();
      };
      options[type].labels.forEach((title,i)=>{
        const input=byId(node('input'),'mtDim'+i);
        input.type='number';input.min='0.1';input.max='5000';input.step='0.1';input.value=values[type][i];
        input.oninput=()=>{values[type][i]=input.valueAsNumber;refresh();};
        fields.append(field(title,input));
      });
      visual.append(panel,fields);content.append(line,visual);refresh();
    }
    function draw() {
      report('');updateRun();
      for(const tab of tabs.children)tab.setAttribute('aria-pressed',String(tab.dataset.mode===mode));
      content.replaceChildren();modelField.hidden=mode==='design';
      if(mode==='preset') {
        drawPreset();
        note.textContent=T('输出可编辑的 .scad 源码与 .stl 模型，可在交付区旋转查看。','Creates editable .scad and .stl files with a rotatable preview.');
      } else if(mode==='code') {
        content.append(field(T('独立三维模型源码','Standalone 3D source'),code));
        code.placeholder='difference() {\n  cube([70,45,3]);\n  translate([5,5,-1]) cylinder(d=3.2,h=5);\n}';
        note.textContent=T('只支持独立几何模型。不能读取外部文件，最长运行 60 秒。','Self-contained geometry only. No external files. 60-second limit.');
      } else {
        content.append(field(T('负责设计','Designer'),member),field(T('建模需求','Design brief'),instruction));
        note.textContent=T('只发给你选择的成员，可能产生模型费用。成员提交的源码仍须遵守本群调用权限。','Only the chosen member receives the request. Model fees may apply. This chat’s tool policy still applies.');
      }
      action.replaceChildren(node('span','',submitText()));
      foot.textContent=mode==='design'?T('会调用 AI','Uses AI'):T('免费 · 不调用 AI','Free · No AI calls');
    }
    const locked=node('div','mtPermission');
    function access() {
      locked.replaceChildren();locked.hidden=st.mode==='write';updateRun();
      if(!locked.hidden) {
        const grant=btn(T('允许修改','Allow changes'),()=>guard(async()=>{
          if(ctx.chat!==chatId || ctx.scope!==st.deliveryScope || ctx.epoch!==tool()?.epoch)throw Error(T('设置已变化，请重新打开。','Settings changed. Please reopen.'));
          const j=await api({action:'permit'},ctx);
          if(ctx.chat!==chatId || ctx.scope!==st.deliveryScope || j.tool.epoch!==tool()?.epoch || st.mode!=='write')
            throw Error(T('请在聊天输入框下方核对当前权限。','Check current permissions below the chat input.'));
          ctx.epoch=j.tool.epoch;access();
        }),'mtButton');
        grant.id='mtPermit';
        locked.append(node('span','',T('工作区仅查看。允许修改后，本群成员和工具都能在此写入文件。','Read-only. Allow changes for both members and tools in this workspace.')),grant);
      }
    }
    body.append(locked);
    async function submit() {
      if(st.mode!=='write')throw Error(T('请先允许修改工作区。','Allow workspace changes first.'));
      if (ctx.chat!==chatId || ctx.scope!==st.deliveryScope || ctx.epoch!==tool()?.epoch)throw Error(T('群聊或设置已变化，请重新打开。','Chat or settings changed. Please reopen.'));
      if (mode==='design') {
        if (!member.value || !instruction.value.trim()) throw Error(T('请选择成员并填写需求。','Select a member and enter a brief.'));
        await api({action:'design',member:member.value,goal:instruction.value,confirmMember:true},ctx);
      } else {
        const value=mode==='code'?code.value:makeSource(type,values[type]);
        if (!value.trim())throw Error(T('请粘贴 OpenSCAD 源码。','Paste your OpenSCAD source.'));
        const [a,b,c,d,e]=values[type];
        const summary=mode!=='preset'?T('自定义源码','Custom source')
          :type==='plate'?[a+' × '+b+' × '+c+' mm',T('孔径 ','Bore ')+d+' mm',T('孔心距边 ','Offset ')+e+' mm'].join(' · ')
          :T('外径 ','OD ')+a+' mm · '+T('内径 ','ID ')+b+' mm · '+T('高度 ','Height ')+c+' mm';
        const ref=revision && {scope:ctx.scope,path:revision.path,version:revision.version,at:revision.decision.at};
        await api({action:'run',source:value,name:name.value,summary,revision:ref},ctx);
      }
      if(ctx.chat===chatId) {
        if(draft && $('input').value.trim()===draft)writeDraft('');
        modal.close();closeDrawers();
        if (reviewOpen() && innerWidth<=760) closeFile(false);
        scrollToLatest();
      }
    }
    open();draw();access();
  }

  function syncRequest(job) {
    const target=$('toolRequest');
    const key=JSON.stringify([chatId,uiLanguage,job?.id,job?.stage]);
    if (key===requestKey)return;
    requestKey=key;
    target.replaceChildren();target.hidden=!job;
    if (!job)return;
    const prompt=job.stage==='confirm', text=node('div','mtRequestText');
    const who=job.from==='user'?T('你','You'):nameOf(job.from);
    text.append(node('strong','',prompt?(job.from==='user'?T('确认运行 OpenSCAD','Run OpenSCAD?'):T(who+' 申请运行 OpenSCAD',who+' requested OpenSCAD')):T('OpenSCAD 正在建模','OpenSCAD is rendering')),
      node('span','',[job.name,job.summary].filter(Boolean).join(' · ')));
    const line=node('div','mtRequestLine'), actions=node('div','mtDecision');
    const details=node('details','mtSourceReview');
    const destination=node('span','',job.workspace);
    details.append(node('summary','',T('核对源码和写入位置','Inspect source and destination')),destination,
      node('pre','',job.source));
    const choice=async value=>{
      for(const b of actions.children)b.disabled=true;
      try {await api({action:'decision',choice:value,id:job.id});}
      catch(e){for(const b of actions.children)b.disabled=false;prefToast(e.message,e.message);await loadState();}
    };
    if (prompt) {
      actions.append(byId(btn(T('拒绝','Decline'),()=>choice('reject')),'mtDeny'),
        byId(btn(T('允许本次','Allow once'),()=>choice('approve'),'mtButton main'),'mtApprove'));
    } else actions.append(byId(btn(T('取消建模','Cancel render'),()=>choice('cancel')),'mtStop'));
    line.append(icon('cube'),text,actions);
    if(prompt) {
      const below=node('div','mtRequestDetail');
      below.append(node('span','',T('新建 .scad 和 .stl 文件 · 5 分钟内有效','Creates .scad and .stl files · Valid for 5 min')),details);
      target.append(line,below);
    }else target.append(line);
  }
  function sync() {
    const t=tool(),section=$('groupTools');
    const key=JSON.stringify([chatId,st.needsRoster,st.needsConnection,t?.enabled,t?.policy,t?.detected,t?.job?.stage,uiLanguage,st.mode,st.members?.map(m=>[m.id,m.enabled])]);
    if(key!==groupKey) {
      groupKey=key;
      section.hidden=!t || !!st.needsRoster;
      const members=(st.members||[]).filter(m=>m.enabled!==false);
      const only=!!t && !members.length && !st.needsRoster && !st.needsConnection;
      bindUI($('memberTitle'),()=>only?T('本群工具','Chat tools'):tr('成员'));
      $('members').hidden=only;
      $('taskPanel').hidden=only && !st.tasks?.length;
      section.classList.toggle('mtToolOnly',only);
      const addOnly=only && !t.enabled;
      const quick=document.querySelector('.cmdQuick');
      for(const b of quick.querySelectorAll('button[data-ask]')) b.remove();
      for(const b of quick.querySelectorAll('button[onclick^="quickTask("]')) b.hidden=!members.length;
      for(const m of members) {
        const ask=btn(nameOf(m.id),()=>quickAsk(m.id),'miniBtn');
        ask.dataset.ask=m.id;quick.insertBefore(ask,quick.querySelector('.danger'));
      }
      const title=node('div','mtToolsHead');
      title.append(node('strong','',only?T('本机运行','On device'):T('本群工具','Chat tools')),
        label(btn('',()=>openSettings('tools'),'plain iconOnly',t?.enabled?'gear':'mtAdd'),T('工具设置','Tool settings')));
      section.replaceChildren(title);
      if(t?.enabled) {
        const state=t.job?.stage==='confirm'?T('待确认','Pending'):t.job?T('建模中','Running'):!t.detected?T('未检测到','Missing'):policyName(t.policy);
        const start=byId(btn(null,()=>wizard(),'plain mtGroupRun','cube'),'groupToolRun');
        start.append(node('span','','OpenSCAD'),node('small','',state));
        start.title=T('打开建模工具','Open modeling tool');
        section.append(start);
      } else title.querySelector('button').prepend(node('span','',T('添加','Add')));
      if(st.members)bindUI($('input'),()=>members.length?(t?.enabled?T('发消息，@ 提及成员或工具','Message, @ a member or tool'):tr('发消息，@ 提及成员'))
        :st.needsConnection&&!t?.enabled?T('先在「服务连接」中接入 AI','Set up an AI service in Connections first')
        :addOnly?T('先在工具设置中启用 OpenSCAD','Enable OpenSCAD in tool settings')
        :T('试试 @OpenSCAD 安装板 70×45×3','Try @OpenSCAD plate 70×45×3'),'placeholder');
    }
    syncRequest(t?.job);
    if(settingsOpen && prefView.page==='tools' && !prefBusy && !$('prefSearch').value && prefKey!==preferenceKey())preferences();
  }
  function reset(){dialog?.close();groupKey=requestKey=prefKey='';}
  function init(){
    glyphs.mtAdd='M12 5v14M5 12h14';
    $('uiLanguage').addEventListener('change',sync);
  }

  // Binary STL preview. Compute flat normals from the triangles, never trust mesh-supplied normals.
  function parseMesh(data) {
    const view=new DataView(data), count=data.byteLength>=84?view.getUint32(80,true):0;
    if (!count || count>400000 || 84+count*50!==data.byteLength)throw Error('STL');
    const low=[Infinity,Infinity,Infinity],high=[-Infinity,-Infinity,-Infinity];
    const coords=new Float32Array(count*9);
    for(let i=0;i<count;i++)for(let j=0;j<9;j++){
      const x=view.getFloat32(96+i*50+j*4,true),k=j%3;
      if(!Number.isFinite(x)||Math.abs(x)>1e7)throw Error('STL');
      low[k]=Math.min(low[k],x);high[k]=Math.max(high[k],x);coords[i*9+j]=x;
    }
    const dims=high.map((v,i)=>v-low[i]),size=Math.hypot(...dims);
    if(!(size>0))throw Error('STL');
    const points=new Float32Array(count*18),center=low.map((v,i)=>(v+high[i])*0.5);
    for(let i=0,j=0;i<coords.length;i+=9){
      const ax=coords[i+3]-coords[i],ay=coords[i+4]-coords[i+1],az=coords[i+5]-coords[i+2];
      const bx=coords[i+6]-coords[i],by=coords[i+7]-coords[i+1],bz=coords[i+8]-coords[i+2];
      const x=ay*bz-az*by,y=az*bx-ax*bz,z=ax*by-ay*bx,n=Math.hypot(x,y,z)||1;
      for(let a=0;a<9;a+=3){
        for(let k=0;k<3;k++)points[j++]=(coords[i+a+k]-center[k])/size;
        points[j++]=x/n;points[j++]=y/n;points[j++]=z/n;
      }
    }
    return {points,dims:dims.map(x=>+x.toFixed(3)),count};
  }
  function webGLMesh(canvas,points) {
    const gl=canvas.getContext('webgl',{antialias:true,alpha:true,premultipliedAlpha:false,preserveDrawingBuffer:true});
    if(!gl)return null;
    function shader(kind,source){
      const s=gl.createShader(kind);gl.shaderSource(s,source);gl.compileShader(s);
      if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error('shader');
      return s;
    }
    const program=gl.createProgram();
    const vs=shader(gl.VERTEX_SHADER,`
      attribute vec3 point, normal;
      uniform mat3 view;
      uniform vec2 scale;
      varying vec3 color;
      void main(){
        vec3 p=view*point, n=view*normal;
        float light=0.54+0.44*dot(n,normalize(vec3(-0.36,0.65,0.85)))+0.09*abs(n.x);
        color=vec3(0.72,0.81,0.91)*clamp(light,0.33,1.0);
        gl_Position=vec4(p.xy*scale,-p.z,1.0);
      }`);
    const fs=shader(gl.FRAGMENT_SHADER,`precision mediump float; varying vec3 color;
      void main(){gl_FragColor=vec4(color,1.0);}`);
    gl.attachShader(program,vs);gl.attachShader(program,fs);gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error('program');
    gl.useProgram(program);
    const buffer=gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,points,gl.STATIC_DRAW);
    for(const [key,offset] of [['point',0],['normal',12]]){
      const loc=gl.getAttribLocation(program,key);gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc,3,gl.FLOAT,false,24,offset);
    }
    const view=gl.getUniformLocation(program,'view'), scale=gl.getUniformLocation(program,'scale');
    gl.enable(gl.DEPTH_TEST);gl.clearColor(0,0,0,0);
    return {
      draw(w,h,m,k){
        gl.viewport(0,0,w,h);gl.clear(gl.DEPTH_BUFFER_BIT | gl.COLOR_BUFFER_BIT);
        gl.uniformMatrix3fv(view,false,m);gl.uniform2f(scale,k*2/w,k*2/h);
        gl.drawArrays(gl.TRIANGLES,0,points.length/6);
      },
      stop(){gl.deleteBuffer(buffer);gl.deleteShader(vs);gl.deleteShader(fs);gl.deleteProgram(program);gl.getExtension('WEBGL_lose_context')?.loseContext();}
    };
  }
  // A small depth-buffered rasterizer keeps the preview usable with hardware acceleration disabled.
  function canvasMesh(canvas,points) {
    const ctx=canvas.getContext('2d');
    let image,depth;
    return {draw(w,h,m,k){
      if (!image || image.width!==w || image.height!==h) {
        image=ctx.createImageData(w,h);depth=new Float32Array(w*h);
      }
      depth.fill(-Infinity);image.data.fill(0);
      const tx=(i,j)=>m[j]*points[i]+m[3+j]*points[i+1]+m[6+j]*points[i+2];
      for(let i=0;i<points.length;i+=18){
        const x0=w*.5+k*tx(i,0), y0=h*.5-k*tx(i,1),z0=tx(i,2);
        const x1=w*.5+k*tx(i+6,0), y1=h*.5-k*tx(i+6,1),z1=tx(i+6,2);
        const x2=w*.5+k*tx(i+12,0), y2=h*.5-k*tx(i+12,1),z2=tx(i+12,2);
        const dx=x1-x0,dy=y1-y0,ex=x2-x0,ey=y2-y0,det=dx*ey-dy*ex;
        if (Math.abs(det)<1e-6)continue;
        const nx=tx(i+3,0),ny=tx(i+3,1),nz=tx(i+3,2);
        const light=Math.max(.33,Math.min(1,.54+.39*(-.36*nx+.65*ny+.85*nz)+.09*Math.abs(nx)));
        const minX=Math.max(0,Math.floor(Math.min(x0,x1,x2))),maxX=Math.min(w-1,Math.ceil(Math.max(x0,x1,x2)));
        const minY=Math.max(0,Math.floor(Math.min(y0,y1,y2))),maxY=Math.min(h-1,Math.ceil(Math.max(y0,y1,y2)));
        for(let y=minY;y<=maxY;y++)for(let x=minX;x<=maxX;x++){
          const u=((x-x0)*ey-(y-y0)*ex)/det,v=((y-y0)*dx-(x-x0)*dy)/det;
          if(u<0||v<0||u+v>1)continue;
          const z=z0+u*(z1-z0)+v*(z2-z0),index=y*w+x;
          if(z<=depth[index])continue;
          depth[index]=z;
          image.data.set([184*light,207*light,232*light,255],4*index);
        }
      }
      ctx.putImageData(image,0,0);
    },stop(){image=depth=null;}};
  }
  function preview(p,data) {
    let mesh;
    try {mesh=parseMesh(data);}catch{return previewEmpty(p,T('此处支持二进制 STL，请导出原文件查看。','Only binary STL is supported. Export to view this file.'));}
    const area=node('div','mtMesh'), toolbar=node('div','mtMeshTools'), size=node('span','',mesh.dims.join(' × ')+' mm');
    const info=node('small','',T('拖动旋转 · 滚轮缩放','Drag to rotate · Scroll to zoom')+'　'+mesh.count.toLocaleString(uiLanguage)+T(' 个三角面',' triangles'));
    let canvas=node('canvas'),renderer,software=false;
    try {renderer=webGLMesh(canvas,mesh.points);} catch {}
    if(!renderer){software=true;canvas=node('canvas');renderer=canvasMesh(canvas,mesh.points);}
    canvas.tabIndex=0;canvas.setAttribute('aria-label',T('三维预览，用方向键旋转，加减键缩放，0 复位','3D preview. Arrows rotate, +/- zoom, 0 resets.'));
    let heading=-.55,tilt=.88,zoom=1,frame=0,drag=null;
    function draw() {
      frame=0;
      if(!livePreview(p))return;
      const dpr=Math.min(software?1.4:2,devicePixelRatio||1);
      const w=Math.max(1,Math.min(2560,Math.round(canvas.clientWidth*dpr)));
      const h=Math.max(1,Math.min(2560,Math.round(canvas.clientHeight*dpr)));
      if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
      const a=Math.cos(heading),b=Math.sin(heading),c=Math.cos(tilt),d=Math.sin(tilt);
      const matrix=[a,c*b,-d*b,-b,c*a,-d*a,0,d,c];
      renderer.draw(w,h,matrix,Math.min(w,h)*.91*zoom);
    }
    function request(){if(!frame)frame=requestAnimationFrame(draw);}
    function resetView(){heading=-.55;tilt=.88;zoom=1;request();}
    function magnify(by){zoom=Math.min(7,Math.max(.32,zoom*by));request();}
    toolbar.append(size,label(btn('−',()=>magnify(1/1.2),'mtMeshBtn'),T('缩小','Zoom out')),
      label(btn('+',()=>magnify(1.2),'mtMeshBtn'),T('放大','Zoom in')),
      label(btn(T('复位','Reset'),resetView,'mtMeshBtn'),T('复位','Reset')));
    canvas.onpointerdown=e=>{if(e.button!==0)return;canvas.setPointerCapture(e.pointerId);drag={id:e.pointerId,x:e.clientX,y:e.clientY};};
    canvas.onpointermove=e=>{
      if(!drag||drag.id!==e.pointerId)return;
      heading+=(e.clientX-drag.x)*.012;tilt+=(e.clientY-drag.y)*.012;drag.x=e.clientX;drag.y=e.clientY;request();
    };
    canvas.onlostpointercapture=()=>drag=null;canvas.ondblclick=resetView;
    canvas.addEventListener('wheel',e=>{e.preventDefault();magnify(Math.exp(Math.max(-.3,Math.min(.3,-e.deltaY*.0015))));},{passive:false});
    canvas.onkeydown=e=>{
      if(e.key==='ArrowLeft')heading-=.14;else if(e.key==='ArrowRight')heading+=.14;
      else if(e.key==='ArrowUp')tilt-=.14;else if(e.key==='ArrowDown')tilt+=.14;
      else if(['+','='].includes(e.key))magnify(1.2);else if(e.key==='-')magnify(1/1.2);
      else if(e.key==='0')resetView();else return;
      e.preventDefault();e.stopPropagation();request();
    };
    area.append(toolbar,canvas,info);$('fileBody').replaceChildren(area);
    p.observer=new ResizeObserver(request);p.observer.observe(canvas);request();
    p.releaseMesh=()=>{cancelAnimationFrame(frame);renderer.stop();};
  }
  return {init,reset,createGroup,profile,fromChat,preferences,sync,revise,preview};
})();
