'use strict';
// The engine owns rounds and deadlines. This view only remembers which row
// the user is reading. Changing the expanded row never starts a project.
window.MacsElection=(()=>{
  let selected='', signature='', open=true, historical=false, previous='', busy=null;
  let lastRound=0, wantsFocus=false, timer=null, draft=null, optsToken='';
  const paths={down:'M6 9l6 6 6-6',again:'M3 11a9 9 0 1 1 2.5 7M3 4v7h7',arrow:'M4 12h15m-6-6 6 6-6 6',
    time:'M12 3a9 9 0 1 0 .01 0M12 7v5l3 2',back:'M20 12H5m6-6-6 6 6 6',check:'M5 12l4 4 10-10',close:'M6 6l12 12M6 18L18 6'};
  const icon=id=>{
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    path.setAttribute('d',paths[id]);svg.append(path);return svg;
  };
  const el=(tag,cls,text)=>node(tag,cls,text);
  const tiny=t=>el('span','elTiny',t);
  function btn(cls,label,fn,glyph) {
    const b=el('button',cls,label);b.type='button';b.onclick=fn;
    if(glyph)b.prepend(icon(glyph));
    return b;
  }
  function portrait(id) {
    // Proposal cards identify the model. The members rail retains its own avatar setting.
    const img=el('img');img.alt='';img.draggable=false;
    const src=AVATAR[id] || avatarSrc(id);
    const fallback=()=>el('span','elFallback',nameOf(id).slice(0,1));
    if(!src)return fallback();
    img.onerror=()=>img.replaceWith(fallback());
    img.src=src;
    if(AVATAR[id])img.style.background=AV_BG[id]||'';
    return img;
  }
  const modeName=mode=>({wait:T('等待选择','Wait for me'),timer:T('延时选择','Timed choice'),auto:T('自动选择','Automatic')})[mode];
  const costName=band=>[T('低','Low'),T('较低','Lower'),T('中等','Medium'),T('较高','Higher'),T('高','High')][band];
  function disable(v) {
    $('elControls').toggleAttribute('inert',v);
    $('elDesk').setAttribute('aria-busy',String(v));
  }
  async function send(data) {
    if(busy || !st.election)return false;
    const id=chatId, mark={};
    const url=q('/api/election'), token=st.election.token;
    busy=mark;disable(true);
    const run=async()=>{
      try{
        const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-MACS-Tools':'1'},body:JSON.stringify({token,...data})});
        const out=await res.json();
        if(id!==chatId || busy!==mark) return false;
        if(!res.ok || !out.ok)throw Error(out.error||T('未保存','Not saved'));
        lastAppliedState=++stateSequence;
        st.election=out.election;
        if(data.action==='repeat' || data.action==='cancel')draft=null;
        if(data.action==='configure' && $('elSetup').open)$('elSetup').close();
        sync();
        await Promise.all([loadState(),poll()]);
        return true;
      }catch(e){
        if(id===chatId && busy===mark) {
          prefToast(e.message||'操作未完成，请重试。','Could not apply that choice. Check the current round.');
          await loadState();
        }
        return false;
      }finally{
        if(busy===mark) {busy=null;disable(false);}
      }
    };
    mark.promise=run();return mark.promise;
  }
  function position() {
    const d=$('elSetup');if(!d.open)return;
    const a=d.anchor?.isConnected?d.anchor:$('elOptions');
    const rect=a.getBoundingClientRect();
    const w=d.offsetWidth,h=d.offsetHeight, edge=10;
    d.style.left=Math.max(edge,Math.min(innerWidth-w-edge,rect.right-w))+'px';
    const y=rect.bottom+h+edge<innerHeight?rect.bottom+6:Math.max(edge,Math.min(innerHeight-h-edge,rect.top-h-6));
    d.style.top=y+'px';
  }
  function settings(anchor) {
    const d=$('elSetup'),r=st.election;
    if(!r || busy)return;
    d.replaceChildren();d.anchor=anchor;optsToken=r.token;
    const form=el('form','elSettings'),top=el('div','elTop');
    const heading=el('h3','',T('选举策略','Election strategy'));heading.id='elSetupTitle';
    const x=btn('elGhost','',()=>d.close(),'close');x.setAttribute('aria-label',T('关闭','Close'));
    top.append(heading,x);form.append(top);
    const list=el('div','elStrategies');
    const delay=el('label','elDelay',T('等待时长','Wait time'));
    const seconds=el('input');seconds.type='number';seconds.min='1';seconds.max='86400';seconds.step='1';seconds.id='elSeconds';
    seconds.value=String(r.settings.seconds);
    delay.append(seconds,el('span','',T('秒','seconds')));
    const save=btn('elPrimary',T('保存','Save'));save.type='submit';save.id='elSave';
    const changed=()=>{
      const mode=form.elements.strategy.value;
      delay.hidden=seconds.disabled=mode!=='timer';seconds.required=!seconds.disabled;
      save.textContent=r.active && mode==='auto'?T('立即自动选择','Choose now'):T('保存','Save');
      position();
    };
    for(const [mode,desc] of [
      ['wait',T('等你确认方案，再开始执行。','Start only after you confirm.')],
      ['timer',T('到时仍未确认，就按排名开工。','Start the top-ranked plan when time runs out.')],
      ['auto',T('互评结束后直接执行排名第一的方案。','Start the top-ranked plan immediately after review.')]
    ]) {
      const row=el('label','elOpt'),radio=el('input'),text=el('span');
      radio.type='radio';radio.name='strategy';radio.value=mode;radio.checked=r.settings.mode===mode;
      radio.onchange=changed;text.append(el('strong','',modeName(mode)),tiny(desc));
      row.append(radio,text);list.append(row);
      if(mode==='timer')list.append(delay);
    }
    const foot=el('div','elActions');
    foot.append(btn('elGhost',T('取消','Cancel'),()=>d.close()),save);
    form.append(list,tiny(T('先看平均分。同分选预估总成本更低的方案，再同分选能力更强的成员。','Highest mean score, then lower estimated cost, then stronger capability.')),foot);
    form.onsubmit=async ev=>{
      ev.preventDefault();save.disabled=true;
      const values={enabled:true,mode:form.elements.strategy.value,seconds:seconds.disabled?r.settings.seconds:Number(seconds.value)};
      await send({action:'configure',settings:values});save.disabled=false;
    };
    d.append(form);d.showModal();$('elOptions').setAttribute('aria-expanded','true');changed();
    form.querySelector('input:checked')?.focus({preventScroll:true});
  }
  async function showReviews(panel,p,r) {
    // Each opening owns fresh DOM. Closing, switching cards or leaving this
    // chat detaches the list, so a late response cannot populate another view.
    const id=chatId,list=el('div','elReviews');
    panel.append(list);
    if(p.reviews.length<r.total-1)panel.append(el('p','',T('部分评审未返回有效评分，均分只计算有效分数。','Only valid reviews count toward the mean.')));
    if(!p.reviews.length)return;
    function draw(reviews) {
      list.replaceChildren(...reviews.map(({judge,score,reason})=>{
        const line=el('p','elReason');
        line.append(el('span','elReviewer',judge?nameOf(judge):'—'),
          el('span','elPoints',score+T(' 分',' pts')),el('span','elComment',reason||T('未附理由','No comment')));
        return line;
      }));
    }
    draw(p.reviews);
    list.setAttribute('aria-busy','true');
    const current=()=>list.isConnected && !panel.hidden && id===chatId && selected===p.author && st.election?.token===r.token;
    try {
      const res=await fetch(q('/api/election'),{method:'POST',mode:'same-origin',cache:'no-store',
        headers:{'Content-Type':'application/json','X-MACS-Tools':'1'},
        body:JSON.stringify({action:'reviewNotes',token:r.token,author:p.author})});
      const data=await res.json();
      if(!current())return;
      if(!res.ok || !data.ok || data.author!==p.author || !Array.isArray(data.reviews) ||
        data.reviews.length!==p.reviews.length)throw Error();
      draw(data.reviews);
    } catch {
      if(current())panel.append(tiny(T('暂时无法显示评分人，已保留匿名评分。','Reviewer names are unavailable. Scores are shown anonymously.')));
    } finally {
      list.removeAttribute('aria-busy');
    }
  }
  function details(p,r) {
    const body=el('div','elDetails');
    for(const [label,value] of [[T('执行计划','Execution'),p.plan],[T('主要风险','Risks'),p.risk]]) {
      if(value) {const line=el('p');line.append(el('strong','',label),document.createTextNode(value));body.append(line);}
    }
    const row=el('div','elEvidence');
    row.append(tiny(T('匿名互评','Peer reviews')+'　'+(p.reviews.length?p.reviews.map(v=>v.score+T(' 分','')).join(T('、',', ')):T('暂无有效评分','No valid scores'))));
    const reasons=el('div','elMore'), costs=el('div','elMore');
    reasons.id='elReviewNotes';costs.id='elEstimate';
    const privacy=el('span','elPrivate',T('评分人仅你可见','Reviewer names are private'));
    privacy.hidden=true;
    const fmt=n=>Number(n.toFixed(4)).toLocaleString(uiLanguage==='en'?'en-US':'zh-CN',{maximumFractionDigits:4});
    const unknown=T('未定价','Unpriced');
    const legacy=p.legacy??p.effort.some(e=>Object.hasOwn(e,'value'));
    costs.append(el('p','',p.units==null?T('有成员缺少单价，本轮不推荐最低成本方案。同分组缺价时按能力决胜。','Missing rates disable the cheapest-plan badge. Tied groups with missing rates use capability.'):
      T('相对成本 '+fmt(p.units)+' 单位，仅用于本轮比较。','Relative cost of '+fmt(p.units)+' units for comparison only.')));
    for(const e of p.effort) {
      const size=[null,T('简短','light'),T('普通','normal'),T('复杂','complex')][e.size];
      const label=e.model?modelName({model:e.model}):nameOf(e.id);
      const rate=legacy?T('旧版系数 ','Legacy factor ')+fmt(11-e.value):
        e.unit==null?unknown:fmt(e.unit/1000000)+(e.manualCost?T('（手动）',' (manual)'):
          e.peak===true?T('（高峰）',' (peak)'):e.peak===false?T('（空闲）',' (off-peak)'):'');
      costs.append(el('p','',label+' · '+rate+T(' × '+e.calls+' 次'+size+'工作，预计返工 '+e.rework+' 次。',' × '+e.calls+' '+size+' calls, plus '+e.rework+' retries.')));
    }
    costs.append(tiny(legacy?T('本轮沿用创建时的旧版成本系数。','This round retains the original cost factors.'):
      T('按开选时的单价系数 × 工作量（简短 1、普通 2、复杂 3）×（调用 + 返工）求和。单价按输入 80%、输出 20% 折合人民币，手动评分会换算为系数。非实际账单。',
      'Sum of rate × effort (1–3) × (calls + retries) at round start. Rates use 80% input and 20% output in CNY or a manual equivalent. Estimates only.')));
    if(p.fallback)costs.append(el('p','',T('部分工作量缺失，已用默认值估算。','Some workload estimates use defaults.')));
    const evidence=el('div','elEvidencePanel');
    for(const [d,label] of [[reasons,T('查看评分依据','Review notes')],[costs,T('成本估算','Cost estimate')]]) {
      const b=btn('elLink',label);
      b.append(icon('down'));b.setAttribute('aria-expanded','false');b.setAttribute('aria-controls',d.id);
      b.onclick=()=>{const show=d.hidden;for(const v of evidence.children)v.hidden=true;
        for(const c of row.querySelectorAll('button'))c.setAttribute('aria-expanded','false');
        d.hidden=!show;b.setAttribute('aria-expanded',String(show));
        reasons.replaceChildren();
        privacy.hidden=!(show && d===reasons && p.reviews.length);
        if(show && d===reasons)showReviews(reasons,p,r);
        if(show)d.scrollIntoView({block:'nearest'});};
      d.hidden=true;
      row.append(b);evidence.append(d);
    }
    row.append(privacy);
    body.append(row,evidence);return body;
  }
  function card(p,r,i) {
    const on=selected===p.author;
    const c=el('article','elCard'+(on?' isOn':'')), pick=btn('elPick','',()=>{
      if(selected===p.author)return;
      selected=p.author;wantsFocus=true;sync();
    });
    pick.dataset.id=p.author;
    pick.setAttribute('aria-expanded',String(on));
    pick.setAttribute('aria-controls','elInfo'+i);
    if(p.recommended) {
      const low=el('span','elLow',T('推荐','Lowest cost'));
      low.title=T('本轮预估总成本最低。自动选择时优先看均分。','Lowest estimated total cost. Automatic selection prioritizes score.');
      c.append(low);
    }
    const copy=el('span','elCopy'),title=el('span','elTitle',p.title);
    title.append(tiny(nameOf(p.author)));
    if(!r.active && p.author===r.choice)title.append(el('span','elChosen',T('已采用','Selected')));
    copy.append(title,el('span','elBrief',p.summary));
    const num=el('span','elNum'),cost=el('span','elNum',p.band==null?T('未定价','N/A'):costName(p.band));
    const score=p.score==null?'—':p.score.toFixed(1);
    num.append(el('b','',score),el('small','',T('综合评分','Score')));
    num.title=p.score==null?T('未收到有效评分','No valid review'):T('实际均分 ','Mean ')+Number(p.score.toFixed(4));
    cost.append(el('small','',T('预估成本','Est. cost')));
    cost.title=T('按各型号的成本和预计工作量估算','Based on model rates and estimated workload');
    pick.append(portrait(p.author),copy,num,cost,el('span','elCheck'));
    const info=on?details(p,r):el('div');info.id='elInfo'+i;info.hidden=!on;
    c.append(pick,info);return c;
  }
  function footer() {
    return el('div','elActions');
  }
  function confirm(label,fn) {
    const b=btn('elPrimary',label,fn);
    b.append(icon('arrow'));b.disabled=!!st.halted;b.id='elConfirm';return b;
  }
  function browse(body,r) {
    const list=el('div','elList');
    for(const [i,p] of r.plans.entries())list.append(card(p,r,i));
    body.append(list);
    if(!r.active)return;
    if(r.plans.some(p=>p.reviews.length<r.total-1)) {
      body.append(el('p','elFoot',r.winner?
        T('部分评分无效，仅按有效均分排序。','Some reviews were invalid. Ranking uses valid scores only.'):
        T('未收到有效评分。请手动选一份方案，或重新选举。','No valid reviews. Pick a plan or run another round.')));
    }
    const bar=footer(),again=btn('elGhost',T('重新选举','New round'),()=>send({action:'edit'}),'again');
    again.id='elAgain';again.disabled=!!st.halted;
    const info=tiny('');info.id='elCountdown';
    const action=confirm(T('由 '+nameOf(selected)+' 领导并开工','Start with '+nameOf(selected)),()=>send({action:'select',id:selected}));
    bar.append(again,info,action);body.append(bar);
  }
  function feedback(body,r) {
    if(!draft)draft={issue:'',wish:'',share:false};
    const form=el('form','elForm');
    const fields=[
      ['issue',T('存在的问题','What went wrong?'),T('例如，方案没有考虑板卡尺寸差异','For example, board dimensions may vary.')],
      ['wish',T('修改意见','What should change?'),T('例如，增加接口间隙校验，尽量减少协作次数','For example, validate port clearance and minimize handoffs.')]
    ];
    form.append(el('p','elIntro',T('重新提案并匿名互评。反馈可留空，本轮不会自动开工。','Members will propose and review again. Feedback is optional. Automatic selection is paused.')));
    for(const [key,label,hint] of fields) {
      const group=el('label','elField',label);group.append(tiny(T('选填','Optional')));
      const input=el('textarea');input.rows=3;input.maxLength=2000;input.placeholder=hint;input.value=draft[key];input.id='el'+key;
      input.oninput=()=>{draft[key]=input.value;};group.append(input);form.append(group);
    }
    const share=el('label','elShare'),checkbox=el('input');checkbox.type='checkbox';checkbox.id='elShare';
    checkbox.checked=draft.share;checkbox.onchange=()=>{draft.share=checkbox.checked;};
    share.append(checkbox,el('span','',T('允许参考上一轮其他成员的匿名方案','Share the last round’s anonymous alternatives with members')));
    const bar=footer(),cancel=btn('elBtn',T('取消','Cancel'),()=>send({action:'cancel'}));
    cancel.id='elCancel';cancel.disabled=!!st.halted;
    const go=confirm(T('开始第 '+(r.number+1)+' 轮','Start round '+(r.number+1)));go.type='submit';
    bar.append(cancel,go);
    form.onsubmit=ev=>{ev.preventDefault();send({action:'repeat',...draft});};
    form.append(share,tiny(T('未勾选时，各成员只参考自己的旧方案和你的反馈。','Otherwise each member sees only their own prior plan and your feedback.')),bar);
    body.append(form);
  }
  function manual(body,r) {
    body.append(el('p','elIntro',T('跳过提案与互评。指定一位领导后，由其安排项目。','Skip proposals and reviews. Pick a leader to organize the project.')));
    const list=el('div','elList');
    for(const m of st.members.filter(m=>m.enabled)){
      const c=el('article','elCard'+(selected===m.id?' isOn':'')),b=btn('elPick elPerson','',()=>{
        selected=m.id;wantsFocus=true;sync();
      });
      b.dataset.id=m.id;b.setAttribute('aria-pressed',String(selected===m.id));
      const text=el('span','elTitle',nameOf(m.id));text.append(tiny(m.model));
      b.disabled=!st.online[m.id];
      b.append(portrait(m.id),text,el('span','elCheck'));c.append(b);list.append(c);
    }
    const bar=footer(),action=confirm(selected?T('由 '+nameOf(selected)+' 领导并开工','Start with '+nameOf(selected)):T('指定并开工','Confirm leader'),()=>send({action:'select',id:selected}));
    action.disabled=!!st.halted || !selected || !st.online[selected];
    bar.append(action);body.append(list,bar);
  }
  function problem(body,r) {
    body.append(el('p','elIntro',r.failures.map(nameOf).join('、')+T(' 未提交有效方案。现有方案已保留，尚未发起互评。',' did not return valid proposals. Other plans have been saved. Reviewing has not started.')));
    const bar=footer(),manual=btn('elBtn',T('改为指定领导','Pick a leader instead'),()=>send({action:'manual'}));
    manual.disabled=!!st.halted;
    bar.append(manual,confirm(T('只重试未完成的成员','Retry missing proposals'),()=>send({action:'retry'})));
    body.append(bar);
  }
  function progress(body,r) {
    const reviewing=r.stage==='review';
    const group=el('div','elProgress');
    group.setAttribute('role','status');
    group.append(el('p','',reviewing?
      T('各成员分别评估其他方案的预期成效与可行性。','Each member reviews the others’ work independently.'):
      T('每位成员独立提交方案。收齐后，MACS 会统一发起匿名互评。','Each member works independently. Anonymous review starts after every proposal is in.')));
    const bar=el('progress');bar.max=r.total;bar.value=r.count;
    group.append(bar,tiny(T('已提交 '+r.count+' / '+r.total,r.count+' / '+r.total+' submitted')));
    body.append(group);
  }
  function hideDesk() {
    open=false;historical=false;sync();
    $('input').focus({preventScroll:true});
  }
  function renderDesk(r) {
    const desk=$('elDesk'),body=el('div','elBody');
    const top=el('div','elTop'),group=el('div','elFlex');
    const labels={
      propose:T('独立提案','Independent proposals'),review:T('匿名互评','Anonymous review'),
      manual:T('指定领导','Appoint a leader'),problem:T('提案未收齐','Missing proposals'),
      choose:T('选择方案','Choose a plan'),feedback:T('重新选举','New election'),selected:T('选举结果','Election results')
    };
    const heading=el('h2','',labels[r.stage]||T('选举领导','Elect a leader'));heading.id='elHeading';
    group.append(heading);
    if(r.stage!=='manual'){
      let desc=T('第 '+r.number+' 轮','Round '+r.number);
      if(['choose','selected'].includes(r.stage)){
        desc+=' · '+(r.plans.every(p=>p.reviews.length===r.total-1)?T(r.plans.length+' 份方案已完成互评',r.plans.length+' plans reviewed'):T('共 '+r.plans.length+' 份方案',r.plans.length+' proposals'));
      }
      group.append(tiny(desc));
    }
    const controls=el('div','elFlex');
    if(r.stage==='choose') {
      const m=btn('elMode',modeName(r.policy.mode),()=>settings(m),r.policy.mode==='timer'?'time':null);
      m.id='elMode';m.disabled=!!st.halted;m.append(icon('down'));controls.append(m);
    }
    top.append(group,controls);
    body.append(top,el('div','elGoal',st.project?.goal||''));
    if(st.halted)body.append(el('p','elIntro',T('已暂停。恢复运行后可以继续操作。','Paused. Resume the project to continue.')));
    const draw={choose:browse,selected:browse,feedback,manual,problem}[r.stage]||progress;
    draw(body,r);
    const before=desk.scrollTop;desk.replaceChildren(body);desk.scrollTop=before;
    if(wantsFocus){
      const b=desk.querySelector('.isOn .elPick');b?.focus({preventScroll:true});
      b?.closest('.elCard').scrollIntoView({block:'nearest'});wantsFocus=false;
    }
  }
  function tick() {
    const r=st.election,field=$('elCountdown');
    if(!r || !field || r.stage!=='choose' || !r.active)return;
    let label='';
    const sec=Math.ceil((r.deadline!=null?Math.max(0,r.deadline-Date.now()):r.remaining||0)/1000);
    if(r.policy.mode==='timer' && r.winner) {
      const clock=[Math.floor(sec/60),sec%60].map(n=>String(n).padStart(2,'0')).join(':');
      label=st.halted?T('已暂停 · 剩余 '+clock,'Paused · '+clock+' left'):T(clock+' 后自动选择 '+nameOf(r.winner)+' 的方案',nameOf(r.winner)+' will start in '+clock);
      if(r.deadline && sec===0) {
        if($('elConfirm'))$('elConfirm').disabled=true;
        if($('elAgain'))$('elAgain').disabled=true;
      }
    }
    if(field.textContent!==label)field.textContent=label;
  }
  function history(parent) {
    const r=st.election;
    if(r?.stage!=='selected' || !r.plans?.length)return;
    const show=btn('elGhost',T('查看选举结果','Election results'),()=>{
      open=true;historical=true;selected=r.choice;sync();
    });
    show.id='elHistory';parent.append(show);
  }
  function sync() {
    const r=st.election,desk=$('elDesk'),tg=$('elToggle'),opts=$('elOptions'),d=$('elSetup');
    const visible=!!r && st.members?.filter(m=>m.enabled).length>1;
    const hint=st.phase==='execute' && st.flowRunning && st.leader
      ? (st.halted?T('项目已暂停，恢复后可发送','Resume the project to send a message'):
        T('发给领导 '+nameOf(st.leader)+'，@ 可直接询问成员','Message '+nameOf(st.leader)+' or @mention a teammate'))
      : visible && r.settings.enabled && !st.flowRunning
      ? T('发送后全员提案并互评，点名请用「单独询问」','Everyone will propose and review. Use “Ask directly” for one member.')
      : tr('发消息，@ 提及成员');
    if($('input').placeholder!==hint)$('input').placeholder=hint;
    $('elControls').hidden=!visible;
    if(d.open && (r?.token!==optsToken || !visible))d.close();
    // An older solo project may still be waiting for its manual selection.
    if(!visible && !r?.active) {reset();return;}
    tg.querySelector('.replyLabel').textContent=T('选举','Elect');
    tg.disabled=!!(r.active || r.stopped);
    tg.setAttribute('aria-checked',String(r.settings.enabled));
    tg.title=r.settings.enabled?T('发送群消息即由全员提案、匿名互评 · ','Send a group message for proposals and blind reviews · ')+modeName(r.settings.mode):T('选举已关闭，正常群聊或 @成员','Election off · Chat normally or @mention a member');
    tg.setAttribute('aria-label',T('项目选举','Project election'));
    opts.title=T('设置选举策略','Configure election strategy');opts.setAttribute('aria-label',opts.title);
    opts.disabled=r.stopped || (r.active && (st.halted || r.stage!=='choose'));
    opts.hidden=opts.disabled || !r.settings.enabled;
    const key=st.project?.startedAt+'|'+r.number;
    if(lastRound!==key) {
      lastRound=key;open=true;historical=false;selected='';draft=null;
    }
    if(previous!==r.stage){
      if(r.stage==='selected')historical=false;
      if(r.stage==='feedback')open=true;
      if(r.stage==='manual')selected='';
      if(r.stage==='choose' && previous!=='feedback')selected='';
      if(r.stage!=='feedback')draft=null;
      if(d.open)d.close();
      desk.scrollTop=0;
    }
    previous=r.stage;
    if(r.plans?.length && !r.plans.some(p=>p.author===selected))selected=r.choice||r.winner||r.plans[0].author;
    const show=(r.active && open) || (historical && r.stage==='selected' && !!r.plans?.length);
    if(show && r.stage==='choose')opts.hidden=true;
    const back=$('elBack');
    back.hidden=!show;
    back.title=T('返回群聊，不影响选举','Back to chat without interrupting the election');
    back.setAttribute('aria-label',back.title);
    back.lastElementChild.textContent=T('群聊','Chat');
    $('elReturn').hidden=!r.active || show;
    if(!$('elReturn').hidden)$('elReturn').textContent=T('返回选举','Return to election')+
      (r.stage==='choose'?T(' · 选择方案',' · Choose a plan'):r.stage==='manual'?T(' · 指定领导',' · Appoint a leader'):'')+'  →';
    const wasHidden=desk.hidden;
    $('chat').hidden=show;desk.hidden=!show;
    if(show)$('toLatest').hidden=true;
    else if(!wasHidden && appPrefs.follow)requestAnimationFrame(()=>{if(desk.hidden)scrollToLatest();});
    clearInterval(timer);timer=null;
    if(show){
      const next=JSON.stringify([r.token,r.stage,r.count,r.number,selected,st.halted,uiLanguage,
        st.members.map(m=>[avatarModeOf(m.id),m.model,st.online?.[m.id]])]);
      if(signature!==next){signature=next;renderDesk(r);}
      tick();
      if(r.stage==='choose' && r.deadline)timer=setInterval(tick,250);
    } else {
      signature='';
      desk.replaceChildren();
    }
  }
  function reset() {
    clearInterval(timer);timer=null;
    $('elDesk').replaceChildren();$('elDesk').hidden=true;
    $('chat').hidden=false;$('elControls').hidden=true;$('elReturn').hidden=true;$('elBack').hidden=true;
    if($('elSetup').open)$('elSetup').close();
    open=true;historical=false;signature=selected=previous='';lastRound=0;busy=null;draft=null;disable(false);
  }
  async function beforePost(text,fromInput) {
    if(busy && !(await busy.promise))return false;
    if(fromInput && st.halted && st.phase==='execute' && !/^\/(?!ask\b)/i.test(text)) {
      prefToast('项目已暂停，草稿已保留。恢复后可发送。','Project paused. Your draft is saved until you resume.');
      return false;
    }
    if(fromInput && st.election?.active && !/^\/(?:leader|help|stop|pause|resume|mode|workspace)\b/i.test(text)) {
      prefToast('正在选举，草稿已保留。请先选定领导或停止项目。','Election in progress. Your draft has been kept.');
      return false;
    }
    if(historical && fromInput)hideDesk();
    return true;
  }
  function init() {
    const d=$('elSetup'),opts=$('elOptions');
    const back=btn('plain elBack','',hideDesk,'back');
    back.id='elBack';back.hidden=true;back.append(el('span'));
    $('phase').before(back);
    $('elToggle').onclick=()=>{
      const r=st.election;
      if(r && !busy)send({action:'configure',settings:{...r.settings,enabled:!r.settings.enabled}});
    };
    opts.onclick=()=>settings(opts);
    d.addEventListener('keydown',ev=>ev.stopPropagation());
    d.addEventListener('close',()=>{opts.setAttribute('aria-expanded','false');d.anchor=null;});
    d.addEventListener('click',ev=>{
      if(ev.target!==d)return;
      const rect=d.getBoundingClientRect();
      if(ev.clientX<rect.left || ev.clientX>rect.right || ev.clientY<rect.top || ev.clientY>rect.bottom)d.close();
    });
    $('elReturn').onclick=()=>{open=true;sync();};
    window.addEventListener('resize',position);
    $('uiLanguage').addEventListener('change',sync);
  }
  return {init,history,beforePost,reset,sync};
})();
