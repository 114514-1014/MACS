'use strict';
window.MacsClients=(()=>{
  const headers={'Content-Type':'application/json','X-MACS-Settings':'1'};
  const names={codex:'ChatGPT',dsh:'DeepSeek',mcode:'MiniMax',kimi:'Kimi'};
  const agents={codex:'Codex CLI',dsh:'DeepSeek Harness',mcode:'MiniMax Code',kimi:'Kimi Code CLI'};
  const protocols={chat:'OpenAI Chat Completions',responses:'OpenAI Responses',messages:'Anthropic Messages',deepseek:'DeepSeek API'};
  let active,opening=false,promptBox,answered;
  const running=job=>['dependency','download','check','cancelling'].includes(job?.phase);
  const byId=(el,id)=>{el.id=id;return el;};
  function button(title,fn,cls='csBtn'){
    const b=node('button',cls,title);b.type='button';b.onclick=fn;return b;
  }
  function logo(p){
    const el=node('img','csLogo');el.alt='';el.src=avatarSrc(p.id);return el;
  }
  function label(title,input){
    const field=node('label','csField');field.append(node('span','',title),input);return field;
  }
  function sourceName(kind,id){
    return {managed:T('MACS 已下载','Installed by MACS'),desktop:kind==='codex'?'Codex Desktop':'DSH Desktop',
      home:T('本机 CLI','Local CLI'),local:T('用户目录','User installation'),profile:T('本机 DSH','Local DSH'),
      system:T('系统安装','System install'),npm:T('本机 npm','Local npm'),next:'DSH NEXT',
      download:T('从官方源下载','Download from official source')}[id];
  }
  function status(p){
    if(running(p.job))return T('接入中','Setting up');
    if(p.issue==='setup')return T('未接入','Not connected');
    if(p.issue)return T('需要检查','Check setup');
    return p.mode==='custom'?T('自定义接口','Custom API'):T('官方接口','Official API');
  }
  function errorText(code){
    const message={
      offline:['无法连接到 MACS，请稍后重试。','Cannot reach MACS. Try again.'],
      network:['下载中断，请检查网络后重试。已校验的文件可复用。','Download interrupted. Check your connection and retry.'],
      integrity:['文件校验失败，已停止安装。请稍后重试。','File verification failed. Try again later.'],
      archive:['无法解压客户端，请重试。','Could not unpack the client. Try again.'],
      source:['下载来源未通过检查，安装已停止。','Could not verify the download source.'],
      size:['下载文件超出大小限制。','File size limit exceeded.'],
      platform:['需要 Windows x64 和 MACS 随附的 Node 24。','Requires Windows x64 and the included Node 24.'],
      dependency:['Kimi 需要 Git Bash。请检查网络或先安装 Git for Windows。','Kimi needs Git Bash. Check your network or install Git for Windows.'],
      storage:['无法保存，请检查 MACS 数据目录的写入权限。','Check write access to your MACS data folder.'],
      space:['磁盘空间不足，请清理后重试。','Free disk space before retrying.'],
      missing:['没有找到此客户端，请重新检测或从官方源下载。','Client missing. Scan again or select an official download.'],
      changed:['客户端有变动，请重新检查并接入。','The client changed. Check and reconnect.'],
      check:['客户端未通过启动检查。可重试或选择从官方源下载。','Startup check failed. Retry or select an official download.'],
      recheck:['检查结果已过期，请重新接入。','The check expired. Please reconnect.'],
      busy:['该服务正在处理中，请稍后重试。','Setup is in progress. Please retry shortly.'],
      key:['请填写有效的 API 密钥。','Enter a valid API key.'],
      conflict:['连接已变更，请重新打开服务连接。','The connection changed. Reopen Connections.'],
      invalid:['无法读取原连接，请重新填写密钥。','Could not read this connection. Enter the key again.'],
      protocol:['此客户端不支持所选协议。','This client does not support that protocol.'],
      address:['请填写完整的公网 HTTPS 基础地址，不含密钥、查询参数或片段。','Use a public HTTPS base URL without credentials, query or fragment.'],
      base:['请填写基础地址，去掉 /responses、/chat/completions、/messages 或 /models。','Use a base URL without a request path such as /responses, /messages or /models.'],
      auth:['服务拒绝了模型列表请求，请检查密钥及权限。也可手动添加模型。','Access to the model list was denied. Check the key or add IDs manually.'],
      listing:['未能获取模型，请检查地址、协议和密钥，也可手动添加。','Could not list models. Check the URL, protocol and key, or add IDs manually.'],
      models:['请添加 1 至 40 个有效的模型 ID。','Add 1 to 40 valid model IDs.']
    }[code];
    return message?T(...message):T('未能完成操作，请重试。','Could not complete setup. Try again.');
  }
  async function request(data,signal){
    let res,j;
    try{
      res=await fetch('/api/clients',{headers,signal,cache:'no-store',...(data?{method:'POST',body:JSON.stringify(data)}:{})});
      j=await res.json();
    }catch{throw Error(errorText('offline'));}
    if(!res.ok)throw Error(errorText(j.code));
    return j;
  }
  async function services(group){
    const placeholder=node('div','prefEmpty',T('正在检测客户端…','Detecting clients…'));
    group.append(placeholder);
    try{
      const info=await request();
      if(!placeholder.isConnected)return;
      placeholder.remove();
      for(const p of info.providers){
        const name=names[p.kind],text=agents[p.kind]+' · '+status(p);
        const action=prefButton(p.mode==='none'&&!p.linked?T('接入','Connect'):T('管理连接','Manage'),()=>open(p.kind));
        action.dataset.connect=p.kind;
        const row=prefRow(group,name,text,action);
        row.prepend(logo(p));
      }
    }catch(e){
      placeholder.textContent=e.message+' ';
      placeholder.append(prefButton(T('重试','Retry'),()=>{placeholder.remove();services(group);}));
    }
  }
  async function changed(){
    ++balGeneration;balLoading=false;
    clearTimeout(balanceRetryTimer);clearTimeout(balanceRefreshTimer);
    balanceRetryTimer=balanceRefreshTimer=null;balanceRetryCount=0;
    try{localStorage.removeItem(BAL_CACHE_KEY);}catch{}
    clearMemberBalances();renderBalanceLoading();void loadBalance(true);
    avatarSettings.close();
    await loadState();
    if(settingsOpen&&prefView.page==='services')drawPrefs();
    if(settingsOpen&&prefView.page==='members')void loadSettings();
  }
  async function open(kind,initial){
    if(active||opening)return;
    opening=true;
    try{
      const data=initial||await request();
      if(!data.providers.length)return;
      await show(data,kind);
    }catch(e){prefToast(e.message,e.message);}
    finally{opening=false;}
  }
  async function init(){
    try{const info=await request();if(info.firstRun)void open(null,info);}catch{}
  }
  function show(data,kind){
    return new Promise(resolve=>{
      const dialog=active=node('dialog','csDialog'),welcome=data.firstRun;
      dialog.setAttribute('aria-labelledby','csTitle');
      const header=node('div','csHead'),heading=node('div');
      heading.append(byId(node('h2','',welcome?T('接入 AI 服务','Connect AI services'):T('服务连接','Connections')),'csTitle'),
        node('p','',welcome?T('按需安装客户端，创建群聊时再选择成员。','Install only the clients you need. Choose members when creating a chat.'):
          T('连接供本机所有群聊使用，修改从下次调用生效。','Used across all chats on this device. Changes apply to the next request.')));
      const close=button(welcome?T('稍后设置','Set up later'):'',()=>leave(),'csLink csClose');
      if(!welcome){close.append(icon('cross'));close.setAttribute('aria-label',tr('关闭'));}
      header.append(heading,close);
      const wrap=node('div','csWrap'),nav=node('nav','csNav'),right=node('div','csRight');
      nav.setAttribute('aria-label',T('AI 服务','AI services'));wrap.append(nav,right);dialog.append(header,wrap);
      let selected,form,finishing=false;
      function menu(){
        nav.replaceChildren();
        for(const p of data.providers){
          const b=button('',()=>{if(selected!==p.kind)pick(p.kind);},'csChoice');
          b.dataset.kind=p.kind;b.setAttribute('aria-pressed',String(selected===p.kind));
          const copy=node('span');
          copy.append(node('b','',names[p.kind]),node('small','',status(p)));
          b.append(logo(p),copy);nav.append(b);
        }
        if(welcome)close.textContent=data.providers.some(p=>p.linked&&!p.issue)?T('完成设置','Done'):T('稍后设置','Set up later');
      }
      function lock(yes){
        for(const b of nav.querySelectorAll('button'))b.disabled=yes;
        close.disabled=yes;
      }
      function pick(k,notice){
        form?.dispose();
        const p=data.providers.find(x=>x.kind===k)||data.providers[0];
        selected=p.kind;menu();
        form=editor(p,{dialog,right,lock,leave,welcome,
          update(result,message){
            data=result;
            pick(p.kind,message);
          }
        },notice);
      }
      async function leave(){
        if(finishing||close.disabled||!dialog.open)return;
        finishing=true;
        if(welcome){
          lock(true);right.inert=true;
          try{await request({action:'finish'});}
          catch(e){finishing=false;right.inert=false;lock(false);form.report(e.message,true);return;}
        }
        form.dispose();dialog.close();dialog.remove();active=null;resolve();
      }
      dialog.oncancel=e=>{e.preventDefault();void leave();};
      dialog.onclose=()=>{if(active===dialog){form?.dispose();dialog.remove();active=null;resolve();}};
      document.body.append(dialog);pick(kind);dialog.showModal();
      // Avoid drawing a keyboard ring over a mouse-opened dialog.
      dialog.focus({preventScroll:true});
    });
  }
  function editor(p,ctx,notice){
    const {kind}=p,{right,lock,leave}=ctx;
    const body=node('div','csBody'),foot=node('div','csFoot'),fields=node('fieldset','csFields');
    const title=node('div','csTitleLine'),details=node('span','csAgent',agents[kind]);
    title.append(node('h3','',names[kind]),details);
    const linked=p.linked;
    if(linked)title.append(button(T('断开连接','Disconnect'),reset,'csLink csRestore'));
    const existing=node('div','csHint csExisting');
    existing.hidden=!linked;
    existing.textContent=p.issue?errorText(p.issue):T('当前使用','Currently using')+' '+status(p)+' · '+(p.endpoint||'');
    if(kind==='kimi' && linked && !p.issue)existing.textContent+=T(' · 工作区内常规编辑自动执行，覆盖文件和命令等操作需确认。',' · Routine workspace edits run automatically. Overwrites and commands require approval.');
    const source=byId(node('select'),'csSource');
    for(const opt of p.options)source.append(new Option(sourceName(kind,opt.source)+(opt.version==='local'?'':' · v'+opt.version),opt.source));
    const hasManaged=p.options.some(o=>o.source==='managed');
    source.append(new Option((hasManaged?T('重新下载','Download again'):sourceName(kind,'download'))+' · v'+p.release,'download'));
    const preferred=running(p.job)?p.job.source:p.client?.source;
    if([...source.options].some(o=>o.value===preferred))source.value=preferred;
    const shell=node('small','csHint',T('Kimi 需要 Git Bash，本次会同时下载到 MACS 私有目录。','Kimi also needs Git Bash. MACS will install a private copy.'));
    shell.hidden=!p.needsShell;
    const modes=node('div','csModes'),choice=node('div','csField csSwitch');
    choice.append(node('span','',T('接入方式','Connection type')),modes);
    const official=button(T('官方接口','Official API'),()=>setMode('official'),'csMode');
    const custom=button(T('自定义','Custom'),()=>setMode('custom'),'csMode');
    modes.append(official,custom);
    const officialInfo=node('div','csOfficial');
    officialInfo.append(node('span','',p.official.endpoint),node('span','',protocols[p.official.protocol]));
    const advanced=node('div','csAdvanced');
    const endpoint=byId(node('input'),'csEndpoint'),protocol=byId(node('select'),'csProtocol');
    endpoint.type='url';endpoint.autocomplete='off';endpoint.spellcheck=false;endpoint.maxLength=400;
    endpoint.placeholder='https://api.example.com/v1';
    for(const v of p.official.protocols)protocol.append(new Option(protocols[v],v));
    protocol.disabled=p.official.protocols.length===1;
    if(p.mode==='custom'){endpoint.value=p.endpoint;protocol.value=p.protocol;}
    advanced.append(label(T('接口地址','Base URL'),endpoint),label(T('接口协议','Protocol'),protocol));
    const protocolHint=node('div','csHint');
    const key=byId(node('input'),'csKey');
    key.type='password';key.autocomplete='new-password';key.maxLength=1024;key.spellcheck=false;
    key.setAttribute('autocapitalize','none');
    const secret=label(T('API 密钥','API key'),key);
    const models=node('div','csModels'),bar=node('div','csBar'),chips=node('div','csChips');
    const addField=byId(node('input'),'csModel');
    addField.placeholder=T('输入模型 ID，按回车添加','Enter a model ID and press Enter');
    addField.setAttribute('aria-label',T('模型 ID','Model ID'));addField.autocomplete='off';addField.spellcheck=false;
    addField.maxLength=140;
    const fetchModels=button(T('获取模型','Fetch models'),list,'csLink csFetch');
    const add=button(T('添加','Add'),()=>addModel(addField.value),'csBtn csAdd');
    const suggestion=byId(node('select'),'csFound');
    suggestion.hidden=true;suggestion.setAttribute('aria-label',T('从列表添加模型','Add a listed model'));
    suggestion.onchange=()=>{if(suggestion.value)addModel(suggestion.value);};
    const count=node('small','csCount');
    bar.append(node('span','',T('可选模型','Available models')),count,fetchModels);
    const line=node('div','csLine');line.append(addField,add);
    models.append(bar,suggestion,line,chips);
    const note=node('div','csHint csNote',T('密钥在本机加密保存，接入时不发送测试消息。','Keys stay encrypted on this device. No test chat is sent.'));
    const setup=node('div','csSourceLine');
    setup.append(label(T('客户端来源','Client source'),source),choice);
    fields.append(title,existing,setup,shell,officialInfo,advanced,protocolHint,secret,models);
    body.append(fields);
    const message=node('div','csMessage'),progress=node('progress','csProgress'),main=button('',connect,'csBtn csPrimary');
    const cancel=button(tr('取消'),cancelJob,'csBtn csCancel');
    message.setAttribute('role','status');progress.hidden=cancel.hidden=true;
    const feedback=node('div','csFeedback');feedback.append(note,message,progress);
    foot.append(feedback,cancel,main);right.replaceChildren(body,foot);
    let mode,selected=[],found=[],disposed=false,jobId='',busy=false,cancelled=false,retry=false;
    const controller=new AbortController(),signal=controller.signal;
    function report(text,bad=false){
      note.hidden=!!text;message.textContent=text;message.classList.toggle('csProblem',bad);
    }
    function setBusy(value,canCancel=false){
      busy=value;fields.disabled=value;lock(value);main.disabled=value;
      cancel.hidden=!value||!canCancel;progress.hidden=!value||!canCancel;
      cancel.disabled=cancelled;
      if(!value){progress.removeAttribute('value');actionLabel();}
    }
    function dispose(){disposed=true;controller.abort();key.value='';}
    function actionLabel(){
      main.textContent=retry?T('重试','Retry'):source.value==='download'?T('下载并接入','Download & connect'):
        !shell.hidden?T('安装依赖并接入','Install dependency & connect'):
        linked&&!p.issue?T('保存连接','Save connection'):T('仅接入','Connect');
    }
    function same(){
      return linked&&mode===p.mode&&(mode==='official'||(endpoint.value.trim()===p.endpoint&&protocol.value===p.protocol));
    }
    function targetChanged(){
      key.value='';found=[];addField.value='';
      selected=same()?[...(p.models||[])]:[];
      key.placeholder=same()?T('已保存，留空沿用原密钥','Saved · leave blank to keep this key'):T('粘贴此服务的 API 密钥','Paste this service’s API key');
      protocolHint.textContent=kind==='codex'?T('Codex 需要支持 Responses 和工具调用的服务。','Codex requires Responses and tool calling.'):
        protocol.value==='messages'?T('填写基础地址，客户端会追加 /v1/messages。','The client adds /v1/messages to this base URL.'):
        T('填写基础地址，通常以 /v1 结尾。','Enter the base URL, usually ending in /v1.');
      paintModels();report('');
    }
    function setMode(next){
      if(mode===next)return;
      mode=next;const on=mode==='custom';
      custom.setAttribute('aria-pressed',String(on));official.setAttribute('aria-pressed',String(!on));
      advanced.hidden=protocolHint.hidden=models.hidden=!on;officialInfo.hidden=on;
      targetChanged();
    }
    function paintModels(){
      chips.replaceChildren();count.textContent=selected.length+' / 40';
      selected.forEach(id=>{
        const chip=button('',()=>{selected=selected.filter(v=>v!==id);paintModels();},'csChip');
        chip.append(node('span','',id),icon('cross'));chip.setAttribute('aria-label',T('移除 ','Remove ')+id);
        chips.append(chip);
      });
      suggestion.replaceChildren(new Option(T('从列表中选择…','Select from list…'),''));
      for(const id of found)if(!selected.includes(id))suggestion.append(new Option(id,id));
      suggestion.hidden=suggestion.options.length===1;
    }
    function addModel(str){
      const id=str.trim();
      if(!/^[a-z0-9][a-z0-9._:@+/-]{0,139}$/i.test(id)||id.includes('..')||id.includes('//')||id.endsWith('/')||
        Object.hasOwn(Object.prototype,id)||(!selected.includes(id)&&selected.length>=40)||(key.value.trim()&&id.includes(key.value.trim()))){
        report(errorText('models'),true);addField.focus();return false;
      }
      if(!selected.includes(id))selected.push(id);
      addField.value='';paintModels();report('');
      chips.lastElementChild?.scrollIntoView({block:'nearest'});return true;
    }
    function validate(){
      if(mode==='custom'){
        const url=endpoint.value.trim();
        if(!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,63}(?::[0-9]+)?(?:\/[a-z0-9._~/-]*)?$/i.test(url)){
          report(errorText('address'),true);endpoint.focus();return false;
        }
        if(/\/(chat\/completions|responses|messages|models|completions)\/?$/i.test(url)){
          report(errorText('base'),true);endpoint.focus();return false;
        }
      }
      if(!(!key.value.trim()&&same())&&!/^[\x21-\x7E]{8,1024}$/.test(key.value.trim())){
        report(errorText('key'),true);key.focus();return false;
      }
      return true;
    }
    const credentials=()=>({kind,version:p.version,mode,key:key.value.trim(),reuse:same()&&!key.value.trim(),
      ...(mode==='custom'?{endpoint:endpoint.value.trim(),protocol:protocol.value}:{})});
    async function list(){
      if(busy||!validate())return;
      setBusy(true);report(T('正在获取可用模型…','Fetching available models…'));
      try{
        const result=await request({action:'models',...credentials()},signal);
        if(disposed)return;
        found=result.models;paintModels();
        report(T('发现 '+found.length+' 个模型，请选择需要的型号。','Found '+found.length+' models. Select the ones you use.'));
      }catch(e){if(!disposed)report(e.message,true);}
      finally{if(!disposed){setBusy(false);if(!suggestion.hidden)suggestion.focus();}}
    }
    function step(j){
      const text={dependency:T('下载 Git Bash','Downloading Git Bash'),download:T('下载并校验','Downloading and verifying'),
        check:T('检查客户端…','Checking client…'),cancelling:T('正在取消…','Cancelling…')}[j.phase];
      const detail=['download','dependency'].includes(j.phase)&&j.bytes>0?' · '+(j.bytes/1048576).toFixed(1)+' MB':'';
      report(text+detail);
      if(j.total>1&&j.phase==='download'){progress.max=j.total;progress.value=j.done;}
      else progress.removeAttribute('value');
    }
    async function cancelJob(){
      if(!jobId||cancelled)return;
      cancelled=true;cancel.disabled=true;
      try{await request({action:'cancel',id:jobId,kind},signal);}
      catch{if(!disposed)report(T('已停止接入，客户端可能仍在下载。','Connection stopped. The client may still be downloading.'));}
    }
    async function checkJob(job,save){
      const id=jobId=job?.id;
      if(!id)throw Error(errorText('recheck'));
      cancel.disabled=false;
      while(running(job)&&!disposed){
        step(job);
        await new Promise(r=>setTimeout(r,460));
        if(disposed)return;
        const result=await request(null,signal);
        job=result.providers.find(v=>v.kind===kind)?.job;
        if(job?.id!==id)break;
      }
      if(disposed)return;
      if(cancelled||job?.phase==='cancelled'){
        report(T('已取消，原连接未变。','Cancelled. Your connection is unchanged.'));return;
      }
      if(job?.id!==id||job?.phase!=='ready')throw Error(errorText(job?.error||'recheck'));
      // A verified download is reusable even if the following key save fails.
      if(source.value==='download'){
        if(![...source.options].some(o=>o.value==='managed'))source.prepend(new Option(sourceName(kind,'managed')+' · v'+p.release,'managed'));
        source.value='managed';shell.hidden=true;
      }
      if(!save){
        ctx.update(await request(null,signal),T('客户端已就绪，请核对设置后接入。','Client ready. Review settings and connect.'));return;
      }
      setBusy(true);report(T('正在保存连接…','Saving connection…'));
      const result=await request({action:'save',...credentials(),models:mode==='custom'?selected:[],job:id},signal);
      key.value='';await changed();
      if(!disposed)ctx.update(result,T('已保存。客户端检查通过，模型权限尚未验证。','Saved. Client check passed. Model access is unverified.'));
    }
    async function connect(){
      if(busy||!validate())return;
      if(mode==='custom'){
        if(addField.value.trim()&&!addModel(addField.value))return;
        if(!selected.length){report(errorText('models'),true);addField.focus();return;}
      }
      await prepare();
    }
    async function prepare(resume){
      cancelled=false;jobId='';retry=false;
      setBusy(true,true);cancel.disabled=true;
      report(T('正在准备客户端…','Preparing client…'));
      try{
        const job=resume||(await request({action:'prepare',kind,source:source.value,allowShell:!!p.needsShell},signal)).providers.find(v=>v.kind===kind)?.job;
        await checkJob(job,!resume);
      }catch(e){if(!disposed){retry=true;report(e.message,true);}}
      finally{if(!disposed)setBusy(false);}
    }
    async function reset(){
      if(busy)return;
      const message=T('断开此服务并清除本次接入的密钥？保留客户端和聊天记录。','Disconnect this service and remove its key? Clients and chats are kept.');
      if(!confirm(message))return;
      setBusy(true);
      try{
        const result=await request({action:'reset',kind,version:p.version},signal);
        key.value='';await changed();
        if(!disposed)ctx.update(result,T('已断开连接。','Disconnected.'));
      }catch(e){if(!disposed)report(e.message,true);}
      finally{if(!disposed)setBusy(false);}
    }
    addField.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();addModel(addField.value);}};
    endpoint.oninput=protocol.onchange=targetChanged;
    key.oninput=()=>{if(found.length){found=[];paintModels();}report('');};
    source.onchange=()=>{retry=false;actionLabel();report('');};
    setMode(p.mode==='custom'?'custom':'official');actionLabel();lock(false);
    if(notice)report(notice);
    if(running(p.job))void prepare(p.job);
    return {dispose,report};
  }
  function approval(item,chat){
    if(!item||promptBox?.ticket!==item.id||promptBox?.owner!==chat){
      promptBox?.close();promptBox?.remove();promptBox=null;
    }
    if(!item){answered=null;return;}
    if(promptBox||answered===item.id||chat!==chatId||document.querySelector('dialog[open]'))return;
    const d=promptBox=node('dialog','csApproval'),actions=node('div','csBar'),error=node('p','csProblem');
    d.ticket=item.id;d.owner=chat;d.setAttribute('aria-labelledby','csApprovalTitle');
    const no=button(T('拒绝','Deny'),()=>answer(false)),yes=button(T('允许一次','Allow once'),()=>answer(true),'csBtn csPrimary');
    actions.append(no,yes);
    d.append(byId(node('h3','',T('Kimi 请求执行操作','Kimi requests permission')),'csApprovalTitle'),
      node('p','csHint',T('请核对本次操作及文件路径。许可仅对这次请求有效。','Check the action and paths. Permission applies only once.')),
      node('pre','',item.detail),error,actions);
    async function answer(allow){
      if(no.disabled||chatId!==chat||promptBox!==d)return;
      no.disabled=yes.disabled=true;
      try{
        const res=await fetch(q('/api/kimi-approval'),{method:'POST',headers:{'Content-Type':'application/json','X-MACS-Tools':'1'},
          body:JSON.stringify({id:item.id,allow})});
        if(!res.ok&&res.status!==409)throw Error();
        answered=item.id;
        if(promptBox===d){d.close();d.remove();promptBox=null;}
        await loadState();
      }catch{no.disabled=yes.disabled=false;error.textContent=errorText('offline');}
    }
    d.oncancel=e=>{e.preventDefault();void answer(false);};
    document.body.append(d);d.showModal();no.focus();
  }
  return {init,services,open,approval};
})();

