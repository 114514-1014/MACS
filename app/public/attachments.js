'use strict';
window.MacsAttachments = (() => {
  const MiB=1024*1024, maxFiles=10, single=25*MiB, total=50*MiB;
  const drafts=new Map();
  let urls=[], chooserChat='', dragTimer, inside=false, viewer, picker, tray, dropHint, addButton;
  function draft(id=chatId) {
    if (!drafts.has(id)) drafts.set(id,{id,text:'',files:[],sending:false});
    return drafts.get(id);
  }
  function hasFiles() {return !!drafts.get(chatId)?.files.length;}
  function imageFile(f) {
    return /^image\/(png|jpeg|webp|gif|bmp|avif)$/i.test(f.type) ||
      (f instanceof File && /\.(?:jpe?g|png|gif|webp|bmp|avif)$/i.test(f.name));
  }
  function localURL(f) {
    const url=URL.createObjectURL(f);
    urls.push(url);
    return url;
  }
  function endpoint(id,f,inline=false) {
    return '/api/attachments/'+encodeURIComponent(f.id)+'?chat='+encodeURIComponent(id)+(inline?'&view=1':'');
  }
  function download(url,name) {
    const a=node('a');a.href=url;a.download=name;
    document.body.append(a);a.click();a.remove();
  }
  const info=f=>[fileExt({path:f.name}).slice(0,10).toUpperCase(),fmtSize(f.size)].filter(Boolean).join(' · ');
  function action(cls,key,label,fn) {
    const b=node('button',cls);b.type='button';
    bindUI(b,label,'aria-label');bindUI(b,label,'title');
    b.append(icon(key));b.onclick=fn;
    return b;
  }
  const officeExt=f=>/\.(docx|pptx|xlsx)$/i.exec(f.name)?.[1].toLowerCase();
  // Read a bounded text sample using the same local ZIP/XML reader as delivery
  // previews. Never render active content or fetch linked resources.
  async function officeText(blob,ext,limit,signal) {
    if (!ext || !blob.size || signal?.aborted) return '';
    const pkg=officePackage(null,await blob.arrayBuffer(),()=>!signal?.aborted);
    let left=12*MiB, text='', end=false;
    async function xml(name) {
      const n=pkg.entries.get(name)?.length||0;
      if (n>4*MiB || (left-=n)<0 || signal?.aborted) throw Error('document budget');
      return pkg.xml(name);
    }
    function line(s) {
      const t=String(s||'').trim();
      if (!t || end) return;
      const rest=Math.max(0,limit-text.length);
      text+=(text?'\n':'')+t.slice(0,rest);
      end=text.length>=limit;
    }
    function paragraphs(root) {
      for (const el of root?.getElementsByTagNameNS('*','p')||[]) {
        if (end) break;
        line(oxText(el));
      }
    }
    if (ext==='docx') {
      const body=oxFirst(await xml('word/document.xml'),'body');
      paragraphs(body);
    } else if (ext==='pptx') {
      const part='ppt/presentation.xml', root=await xml(part), links=await pkg.relations(part);
      let names=oxKids(oxFirst(root,'sldIdLst'),'sldId').map(el=>links.get(oxLink(el))).filter(Boolean);
      if (!names.length) names=[...pkg.entries.keys()].filter(n=>/^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
      for (const [i,name] of names.slice(0,48).entries()) {
        if (end) break;
        const page=await xml(name);
        if (!page || oxAttr(page,'show')==='0') continue;
        line(T('第 '+(i+1)+' 页','Slide '+(i+1)));paragraphs(page);
      }
    } else if(ext==='xlsx') {
      const part='xl/workbook.xml', root=await xml(part), links=await pkg.relations(part);
      const strings=oxKids(await xml('xl/sharedStrings.xml'),'si');
      for (const sheet of oxKids(oxFirst(root,'sheets'),'sheet').slice(0,12)) {
        if (end) break;
        if (['hidden','veryHidden'].includes(oxAttr(sheet,'state'))) continue;
        const data=await xml(links.get(oxLink(sheet)));
        if (!data) continue;
        line('['+(oxAttr(sheet,'name')||'Sheet')+']');
        for(const row of oxKids(oxFirst(data,'sheetData'),'row').slice(0,400)) {
          if (end) break;
          if (oxAttr(row,'hidden')==='1') continue;
          const values=[];
          for(const cell of oxKids(row,'c').slice(0,48)) {
            const type=oxAttr(cell,'t'), v=oxChild(cell,'v')?.textContent||'';
            const val=type==='s'?oxText(strings[Number(v)]):type==='inlineStr'?oxText(cell):v;
            if (val) values.push((oxAttr(cell,'r')||'')+' '+val.slice(0,1024));
          }
          line(values.join('  ·  '));
        }
      }
    }
    return text.slice(0,limit).toWellFormed();
  }
  async function metadata(files) {
    const list=[],budget=Math.floor(8000/files.length);
    for (const f of files) {
      const m={name:f.name,size:f.size}, ext=officeExt(f);
      if (ext) {
        try {
          const text=await officeText(f,ext,budget);
          if (text) m.excerpt=text;
        } catch { /* Keep the original file even when no excerpt can be made. */ }
      }
      list.push(m);
    }
    return list;
  }
  function preview(f,id,src) {
    viewer?.close();
    const dialog=node('dialog','macsAttachViewer'), head=node('div','macsAttachHeader');
    viewer=dialog;
    const title=node('div','macsAttachTitle');
    title.append(node('strong','',f.name),node('span','',info(f)));
    const dismiss=action('plain iconOnly','cross',()=>T('关闭','Close'),()=>dialog.close());
    head.append(title);
    if (id) head.append(action('plain iconOnly','download',()=>T('另存为','Save as'),()=>download(endpoint(id,f),f.name)));
    head.append(dismiss);
    const content=node('div','macsAttachPreview');
    dialog.append(head,content);dialog.setAttribute('aria-label',f.name);
    const abort=new AbortController();
    dialog.onclose=()=>{abort.abort();dialog.remove();if (viewer===dialog) viewer=null;};
    dialog.addEventListener('click',e=>{
      if (e.target!==dialog) return;
      const r=dialog.getBoundingClientRect();
      if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) dialog.close();
    });
    document.body.append(dialog);dialog.showModal();dismiss.focus({preventScroll:true});
    const notice=text=>{content.replaceChildren(kindIcon({path:f.name}),node('div','',text));};
    if (imageFile(f)) {
      const img=node('img');img.alt=f.name;img.draggable=false;
      img.onerror=()=>notice(T('无法显示这张图片','Cannot display this image'));
      img.src=src;content.append(img);
      return;
    }
    if (!f.size) return notice(T('空文件','Empty file'));
    const ext=fileExt({path:f.name});
    const office=officeExt(f);
    if (!office && ![...previewTextTypes,'csv','tsv','ini','toml','sql','srt','vue','tsx','log','svg'].includes(ext)) {
      return notice(id?T('可另存原文件后查看','Save a copy to view this file'):T('发送时将附上原文件','The original file will be sent'));
    }
    content.textContent=T('读取中…','Loading…');
    (async()=>{
      const max=128*1024;
      let blob=f;
      if(id) {
        const res=await fetch(endpoint(id,f),{cache:'no-store',signal:abort.signal,headers:{'X-MACS-Files':'1'}});
        if(!res.ok) throw Error();
        blob=await res.blob();
      }
      if(office) {
        const value=await officeText(blob,office,24000,abort.signal);
        if (abort.signal.aborted) return;
        if (!value) throw Error('empty');
        title.lastChild.textContent+=' · '+T('文字摘录','Text excerpt');
        content.replaceChildren(node('pre','',value+(value.length>=24000?'\n…':'')));
        return;
      }
      const bytes=new Uint8Array(await blob.slice(0,max).arrayBuffer());
      const enc=bytes[0]===255 && bytes[1]===254?'utf-16le':bytes[0]===254 && bytes[1]===255?'utf-16be':'utf-8';
      const text=new TextDecoder(enc,{fatal:true}).decode(bytes,{stream:blob.size>max});
      if (text.includes('\0')) throw Error();
      if(abort.signal.aborted) return;
      content.replaceChildren(node('pre','',text+(blob.size>max?T('\n\n…仅预览前 128 KB','\n\n…First 128 KB shown'):'')));
    })().catch(()=>{if(!abort.signal.aborted) notice(T('暂时无法预览此文件','Preview unavailable'));});
  }
  function card(f,id=null) {
    const isImg=imageFile(f), isDraft=!id;
    const box=node('div','macsAttachCard'+(isImg?' isImage':''));
    const open=node('button','macsAttachOpen');open.type='button';
    const src=isImg?(isDraft?localURL(f):endpoint(id,f,true)):null;
    if(isImg) {
      const img=node('img','macsAttachThumb');img.alt='';img.draggable=false;
      img.loading=id?'lazy':'eager';img.decoding='async';
      img.onerror=()=>{box.classList.remove('isImage');img.replaceWith(kindIcon({path:f.name}));};
      img.src=src;open.append(img);
    } else open.append(kindIcon({path:f.name}));
    const text=node('span','macsAttachMeta');
    text.append(node('span','macsAttachName',f.name),node('span','macsAttachSize',info(f)));
    open.append(text);open.title=f.name;
    bindUI(open,()=>T('查看 ','View ')+f.name,'aria-label');
    open.onclick=()=>preview(f,id,src);
    const act=isDraft?action('plain macsAttachAction','cross',()=>T('移除 ','Remove ')+f.name,()=>{
      const d=draft(),idx=d.files.indexOf(f);
      if (idx<0 || d.sending) return;
      d.files.splice(idx,1);paint();$('input').focus();
    }):action('plain macsAttachAction','download',()=>T('另存为 ','Save ')+f.name,()=>download(endpoint(id,f),f.name));
    act.disabled=isDraft && draft().sending;
    box.append(open,act);
    return box;
  }
  function history(parent,m,id) {
    if (!Array.isArray(m.attachments) || !m.attachments.length) return;
    const list=node('div','macsAttachHistory');
    for (const f of m.attachments) list.append(card(f,id));
    parent.classList.add('withAttachments');
    parent.append(list);
  }
  function paint(scroll=false) {
    const d=draft(),input=$('input'), send=document.querySelector('.sendBtn');
    const follow=atEnd(), oldLeft=tray.scrollLeft;
    for(const url of urls) URL.revokeObjectURL(url);
    urls=[];
    tray.replaceChildren(...d.files.map(f=>card(f)));
    tray.hidden=!d.files.length;
    tray.scrollLeft=scroll?tray.scrollWidth:oldLeft;
    input.readOnly=d.sending;addButton.disabled=d.sending;send.disabled=d.sending;
    input.closest('.composer').classList.toggle('macsSending',d.sending);
    input.closest('.composer').setAttribute('aria-busy',String(d.sending));
    resizeDraft();
    if (follow) scrollToLatest();
  }
  function rejectReason(d) {
    if (!d.id) return T('请先打开一个群聊','Open a chat first');
    if (d.sending) return T('正在发送，请稍候','Sending, please wait');
    if (d.id!==chatId) return T('群聊已切换，请重新选择文件','Chat changed. Choose the files again.');
    return '';
  }
  function add(files,id=chatId,folders=false) {
    const d=draft(id), reason=rejectReason(d);
    if(reason) return settingsToast(()=>reason);
    let used=d.files.reduce((n,f)=>n+f.size,0),added=0,warning='';
    if (folders) warning=T('请选择文件，暂不支持文件夹','Folders are not supported. Choose individual files.');
    for(const f of files) {
      if(d.files.length>=maxFiles){warning=T('每条消息最多添加 10 个附件','Up to 10 attachments per message');break;}
      if(f.size>single){warning=T('已跳过超过 25 MB 的文件','Files over 25 MB were skipped');continue;}
      if(used+f.size>total){warning=T('附件合计不能超过 50 MB','Attachments cannot exceed 50 MB in total');continue;}
      if(d.files.some(other=>other===f || (other.name===f.name && other.size===f.size && other.lastModified===f.lastModified))) {
        warning=T('已跳过重复文件','Duplicate file skipped');continue;
      }
      used+=f.size;d.files.push(f);added++;
    }
    if(added) {
      closeTools();
      paint(true);
      if (!document.querySelector('dialog[open]') && !settingsOpen) {
        closeDrawers();$('input').focus({preventScroll:true});
      } else if (!warning) warning=T('附件已添加到当前群聊的草稿','Added to this chat’s draft');
    }
    if(warning) settingsToast(()=>warning);
  }
  function change(id) {
    if(chatId===id) return;
    viewer?.close();
    if (chatId) {
      const prior=draft();
      prior.text=$('input').value;
      if(!prior.text && !prior.files.length && !prior.sending) drafts.delete(chatId);
    }
    clearDrop();
    $('input').value=draft(id).text;
  }
  function clearDrop() {
    clearTimeout(dragTimer);
    if (dropHint) dropHint.hidden=true;
  }
  function fileDrag(e) {
    return !inside && Array.from(e.dataTransfer?.types || []).includes('Files');
  }
  function drag(e) {
    if(!fileDrag(e)) return;
    e.preventDefault();e.stopPropagation();
    const error=rejectReason(draft());
    e.dataTransfer.dropEffect=error?'none':'copy';
    if(dropHint.hidden) {
      dropHint.lastChild.textContent=error || T('松开，添加到「','Drop to attach to “')+($('chatTitle').textContent || T('当前群聊','this chat'))+T('」','”');
      dropHint.hidden=false;
    }
    clearTimeout(dragTimer);dragTimer=setTimeout(clearDrop,850);
  }
  function filesOf(dt) {
    let folders=false, files=[];
    const items=Array.from(dt.items || []).filter(i=>i.kind==='file');
    for (const item of items) {
      if(item.webkitGetAsEntry?.()?.isDirectory) {folders=true;continue;}
      const f=item.getAsFile(); if(f) files.push(f);
    }
    if (!items.length) files=Array.from(dt.files || []);
    return {files,folders};
  }
  function setup() {
    tray=$('attachmentTray');picker=$('attachmentPicker');addButton=$('attachBtn');
    const label=()=>T('添加图片或文件','Attach images or files');
    bindUI(addButton,label,'aria-label');
    bindUI(addButton,()=>label()+T(' · 也可以拖入或粘贴（最多 10 个，单个 25 MB，共 50 MB）',' · Drop or paste (10 files, 25 MB each, 50 MB total)'),'title');
    bindUI(tray,()=>T('待发送附件','Pending attachments'),'aria-label');
    addButton.onclick=()=>{chooserChat=chatId;picker.value='';picker.click();};
    picker.onchange=()=>{const files=Array.from(picker.files);picker.value='';add(files,chooserChat);};
    tray.addEventListener('wheel',e=>{
      if (e.deltaX || !e.deltaY || e.ctrlKey || tray.scrollWidth<=tray.clientWidth) return;
      tray.scrollLeft+=e.deltaY;e.preventDefault();
    },{passive:false});
    dropHint=node('div','macsFileDrop');dropHint.hidden=true;
    dropHint.append(icon('attach'),node('span'));document.body.append(dropHint);
    window.addEventListener('dragstart',()=>{inside=true;},true);
    window.addEventListener('dragend',()=>{inside=false;clearDrop();},true);
    for (const event of ['dragenter','dragover']) window.addEventListener(event,drag,true);
    window.addEventListener('dragleave',e=>{if(!e.relatedTarget) clearDrop();},true);
    window.addEventListener('blur',()=>{inside=false;clearDrop();});
    window.addEventListener('drop',e=>{
      clearDrop();
      if(!fileDrag(e)) return;
      e.preventDefault();e.stopPropagation();
      const {files,folders}=filesOf(e.dataTransfer);
      add(files,chatId,folders);
    },true);
    document.addEventListener('paste',e=>{
      if (e.defaultPrevented || !e.clipboardData || settingsOpen || document.querySelector('dialog[open]')) return;
      if (e.target!==$('input') && e.target.closest?.('input,textarea,[contenteditable]')) return;
      const {files,folders}=filesOf(e.clipboardData);
      if (!files.length && !folders) return;
      e.preventDefault();add(files,chatId,folders);
    });
  }
  function submit(text) {
    const d=draft();
    if(!d.files.length || d.sending) return;
    d.text=$('input').value;d.sending=true;
    paint();
    return post(text,true,d).finally(()=>{
      d.sending=false;
      if (chatId===d.id) {paint();if(!document.querySelector('dialog[open]') && !settingsOpen) $('input').focus({preventScroll:true});}
    });
  }
  async function upload(d,text) {
    const files=await metadata(d.files);
    const header=new TextEncoder().encode(JSON.stringify({text,files}));
    if (header.byteLength>256*1024) {prefToast('消息太长，请缩短文字再发送','Shorten your message before sending');return;}
    const size=new DataView(new ArrayBuffer(4));size.setUint32(0,header.byteLength);
    let res,j;
    try {
      res=await fetch('/api/attachments?chat='+encodeURIComponent(d.id),{
        method:'POST',headers:{'X-MACS-Files':'1'},
        body:new Blob([size,header,...d.files],{type:'application/octet-stream'})
      });
      j=await res.json();
    } catch {
      prefToast('发送未确认，草稿已保留。请检查连接或原文件。','Send not confirmed. Draft kept. Check your connection and original files.');return;
    }
    if (!res.ok || !j.ok) {
      prefToast(j.error || '未能发送，草稿已保留','Could not send attachments. Your draft was kept.');return;
    }
    d.files=[];
    if (d.id===chatId) {
      if ($('input').value.trim()===text) $('input').value='';
      d.text=$('input').value;
      viewer?.close();paint();scrollToLatest();
    } else if (d.text.trim()===text) d.text='';
    return j;
  }
  return {setup,change,paint,hasFiles,history,submit,upload};
})();
