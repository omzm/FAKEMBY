
var app=document.getElementById('app');
var state=null;
var tmdbQuery='', tmdbResults=[], tmdbSearched=false;
var ICO={
 play:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
 sync:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-3M4 5v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3M20 19v-4h-4"/></svg>',
 server:'<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/></svg>',
 users:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
 plus:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  tmdb:'<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8 12h8M12 8v8"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2"/></svg>',
 shield:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
 logout:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/><path d="M21 19V5a2 2 0 0 0-2-2h-6"/></svg>'
};
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function fmt(n){return Number(n||0).toLocaleString('zh-CN');}
function when(v){if(!v)return '未完成';var d=new Date(v);return isNaN(d.getTime())?String(v):d.toLocaleString('zh-CN');}
async function api(path,opts){
  opts=opts||{};
  var r=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'},credentials:'same-origin'},opts));
  var d={};try{d=await r.json();}catch(e){}
  if(!r.ok)throw new Error(d.ErrorMessage||('HTTP '+r.status));
  return d;
}
function loginView(msg){
  app.innerHTML='<div class="login-wrap"><div class="login-card">'+
    '<div class="login-brand"><span class="brand-mark">'+ICO.play+'</span><span class="brand-copy"><span class="brand-title">FAKEMBY</span><span class="brand-sub">EMBY GATEWAY</span></span></div>'+
    '<h1>管理面板</h1><p class="login-desc">输入部署时设置的面板管理密码。它不是 Emby 播放账号密码。</p>'+
    '<form class="login-form" onsubmit="doLogin(event)"><label class="field"><span>面板管理密码</span><input id="pw" type="password" autocomplete="current-password" placeholder="输入管理密码" required autofocus></label>'+
    '<button class="btn login-btn" id="loginBtn" type="submit">进入面板</button></form>'+
    '<p class="err" id="loginErr">'+esc(msg||'')+'</p><p class="login-foot">本地媒体库 · 多账号 · 同步管理</p></div></div>';
}
async function doLogin(e){
  if(e)e.preventDefault();
  var pw=document.getElementById('pw');var btn=document.getElementById('loginBtn');
  btn.disabled=true;btn.textContent='验证中…';
  try{await api('/panel/api/login',{method:'POST',body:JSON.stringify({password:pw.value})});await main();}
  catch(ex){loginView(ex.message||'登录失败');}
}
function statCard(label,value,foot,id,badge){
  return '<div class="stat">'+(badge?'<span class="stat-badge">'+badge+'</span>':'')+'<div class="stat-label">'+label+'</div><div class="stat-value"'+(id?' id="'+id+'"':'')+'>'+value+'</div><div class="stat-foot">'+foot+'</div></div>';
}
function tmdbTypeLabel(type){return ({1:'电影',2:'连续剧',3:'综艺',4:'动漫'})[Number(type)]||'';}
function tmdbCard(t){
  t=t||{};var full=t.full||{},inc=t.incremental||{};
  var enabled=!!t.enabled,keySet=!!t.keySet;
  var eligible=Number(t.eligible||0),matched=Number(t.matched||0),matchedToday=Number(t.matchedToday||0);
  var pct=eligible?Math.min(100,Math.round(matched*100/eligible)):0;
  var running=!!full.running,done=!!full.done,started=!!full.started;
  var tag=enabled?(running?'全量匹配中':(keySet?'已开启':'缺少 Key')):'未开启';
  var tagClass=!enabled?'':(running?'warn':(keySet?'ok':'err'));
  var fullTotal=Number(full.total||eligible)||0;
  var fullLabel=running?'全量匹配中':(done?'全量已完成':(started?'全量已暂停':'全量未开始'));
  var fullDetail=running?('已处理 '+fmt(full.processed||0)+(fullTotal?' / '+fmt(fullTotal):'')):(done?'新入库和旧库都已跑过一遍':(started?'上次中断在全量游标处':'开启后从新入库倒序开始'));
  var startLabel=running?'匹配中…':(done?'重新全量':(started?'继续全量':'开始全量'));
  var failed=Number(t.failedCount||0),retry=t.retry||{},retryRunning=!!retry.running;
  var err=full.error||inc.error||retry.error||'';
  return '<section class="card"><div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.tmdb+'</span><div><h2>TMDB 聚合匹配</h2><p class="card-sub">为电影、连续剧、动漫、综艺写入 TMDB ID，Forward / Rex 才能按作品聚合</p></div></div><span class="tag '+tagClass+'">'+tag+'</span></div>'+
    '<label class="tmdb-switch-row"><span class="tmdb-switch-copy"><b>开启 TMDB 聚合匹配</b><small>关闭后不再向播放器输出 Tmdb，但已保存的匹配不会删除</small></span><input id="tmdbToggle" type="checkbox" '+(enabled?'checked':'')+' onchange="toggleTmdb(this.checked)"><span class="tmdb-switch"></span></label>'+
    '<form class="setting-row" onsubmit="saveTmdbKey(event)"><label class="field"><span>TMDB API Key</span><input id="tmdbKey" type="password" autocomplete="off" placeholder="'+(keySet?'已配置，留空不修改':'填写 v3 API Key 或 v4 Read Token')+'"></label><button class="btn" id="tmdbKeyBtn" type="submit">保存 Key</button></form>'+
    '<p class="hint">Key 加密保存在本机，不回显。首次开启自动全量匹配，之后只补新增条目。</p>'+
    (!enabled?(err?'<p class="form-msg err">'+esc(err)+'</p>':'')+'</section>':
    '<div class="tmdb-meter"><div class="tmdb-meter-head"><span>已匹配 <b>'+fmt(matched)+'</b> / '+fmt(eligible)+' 条 <span style="color:#e5484d">今日 +'+fmt(matchedToday)+'</span></span><span>'+pct+'%</span></div><div class="tmdb-bar"><i style="width:'+pct+'%"></i></div></div>'+
    '<div class="tmdb-state"><span>'+fullLabel+' · '+fullDetail+'</span><span>'+(running&&full.current?'正在：'+esc(full.current):'')+'</span></div>'+
    '<div class="tmdb-actions"><button class="btn" type="button" onclick="startTmdbFull()" '+(running||!enabled?'disabled':'')+'>'+startLabel+'</button><button class="ghost" type="button" onclick="stopTmdbFull()" '+(running?'':'disabled')+'>停止全量</button><button class="ghost" type="button" onclick="retryTmdbFailed()" '+(retryRunning||!enabled||!keySet||failed<=0?'disabled':'')+'>'+(retryRunning?'重试中 '+fmt(retry.processed||0)+'/'+fmt(retry.total||failed):'重试失败项 '+fmt(failed))+'</button>'+(retryRunning?'<button class="ghost" type="button" onclick="stopTmdbRetry()">停止重试</button>':'')+'<button class="ghost" type="button" onclick="main()">刷新状态</button></div>'+
    (failed>0||retryRunning?'<div class="tmdb-state"><span>待重试 <b>'+fmt(failed)+'</b> 条'+(retryRunning?' · 重试已处理 '+fmt(retry.processed||0)+'，成功 '+fmt(retry.matched||0):'')+'</span><span>'+(retry.current?'正在：'+esc(retry.current):'')+'</span></div>':'')+
    (failed>0&&(t.failedItems||[]).length?'<div class="tmdb-results tmdb-failed-list">'+(t.failedItems||[]).map(function(it){
      return '<div class="tmdb-result"><div class="tmdb-result-main"><div class="tmdb-result-name">'+esc(it.name)+'</div><div class="tmdb-result-meta">'+esc(it.error||'未匹配')+' · 已试 '+fmt(it.attempts||1)+' 次</div></div><div class="tmdb-result-actions"><button class="ghost sm" type="button" onclick="retryTmdbOne('+Number(it.vodId)+',this)" '+(retryRunning||!enabled||!keySet?'disabled':'')+'>重试</button></div></div>';
    }).join('')+'</div>':'')+
    (err?'<p class="form-msg err">'+esc(err)+'</p>':'')+
    '<form class="tmdb-search" onsubmit="searchTmdb(event)"><label class="field"><span>搜索本地库并单独匹配</span><input id="tmdbSearch" value="'+esc(tmdbQuery)+'" placeholder="输入电影 / 剧集名称" autocomplete="off"></label><button class="btn" type="submit" id="tmdbSearchBtn">搜索</button></form>'+
    '<div class="tmdb-results" id="tmdbResults"></div>'+
    '<p class="hint">匹配有误时点「指定 ID」修正。</p></section>');
}
function qualityNums(q){
  q=q||{};var minW=Number(q.minWidth||1920);
  return '<div class="nums"><div><span>已探测</span><b>'+fmt(q.probed||0)+'</b></div><div><span>已屏蔽</span><b>'+fmt(q.blocked||0)+'</b></div><div><span>阈值</span><b>'+fmt(minW)+'px</b></div></div>';
}
function qualityCard(q){
  q=q||{};var running=!!q.running,done=!!q.done,started=!!q.started;
  var minW=Number(q.minWidth||1920);
  var tag=running?'探测中':(done?'已探完':(started?'已中断':'未开始'));
  var tagCls=running?'warn':(done?'ok':(started?'warn':''));
  return '<section class="card"><div class="card-head"><div class="card-title"><div><h2>画质屏蔽</h2><p class="card-sub">探测真实分辨率，等效宽度低于阈值的条目不进入播放器列表（宽银幕片按高度折算，不误杀）</p></div></div><span class="tag '+tagCls+'">'+tag+'</span></div>'+
  (running&&q.current?'<p class="hint">正在探测：'+esc(q.current)+'</p>':'')+
  '<div class="tmdb-actions"><button class="btn" type="button" onclick="startQualityProbe()" '+(running?'disabled':'')+'>'+(running?'探测中…':(done?'重新探测':(started?'继续探测':'开始探测')))+'</button><button class="ghost" type="button" onclick="stopQualityProbe()" '+(running?'':'disabled')+'>停止探测</button><button class="ghost" type="button" onclick="main()">刷新状态</button></div>'+
  '<form class="setting-row" onsubmit="saveQualityMinWidth(event)"><label class="field"><span>屏蔽阈值（等效宽度 px，720p 及以下屏蔽）</span><input id="qualityMinWidth" type="number" min="0" max="3840" step="1" value="'+minW+'"></label><button class="btn" type="submit">保存阈值</button></form>'+
  '<p class="hint">只对已探测的条目生效；未探测的暂时保留，后台探测会逐步覆盖全库。改阈值立即生效，不用重启。</p></section>';
}
async function startQualityProbe(){try{await api('/panel/api/quality/start',{method:'POST',body:JSON.stringify({})});await main();toast('画质探测已启动','ok');}catch(ex){toast(ex.message,'err');}}
async function stopQualityProbe(){try{await api('/panel/api/quality/stop',{method:'POST'});toast('已请求停止画质探测','ok');await main();}catch(ex){toast(ex.message,'err');}}
async function saveQualityMinWidth(e){e.preventDefault();var v=document.getElementById('qualityMinWidth');try{await api('/panel/api/quality/min-width',{method:'POST',body:JSON.stringify({width:Number(v.value)||0})});await main();toast('阈值已保存','ok');}catch(ex){toast(ex.message,'err');}}
var qualityBlockedShown=false,qualityBlockedList=[],qualityBlockedTotal=0,qualityBlockedSeq=0,qualityBlockedAutoDone=false;
var qualityBlockedSearch='',qualityBlockedSearchTimer=null;
function onQualityBlockedSearchInput(v){
  qualityBlockedSearch=String(v||'').trim();
  clearTimeout(qualityBlockedSearchTimer);
  if(!qualityBlockedSearch){loadQualityBlocked(false);return;}
  qualityBlockedSearchTimer=setTimeout(function(){loadQualityBlocked(false);},300);
}
function clearQualityBlockedSearch(){
  qualityBlockedSearch='';var inp=document.getElementById('qualityBlockedSearchInput');if(inp)inp.value='';
  loadQualityBlocked(false);
}
function toggleQualityBlocked(){
  qualityBlockedShown=!qualityBlockedShown;
  if(qualityBlockedShown)loadQualityBlocked(false);else renderQualityBlocked();
  syncQualityToggleBtn();
}
/* 卡片在 main() 里才重渲染，点“查看/收起”与自动展开之间按钮文案会滞后，单独同步一次。 */
function syncQualityToggleBtn(){
  var b=document.querySelector('[onclick="toggleQualityBlocked()"]');
  if(!b)return;
  var n=(state&&state.quality)?Number(state.quality.blocked||0):0;
  b.textContent=(qualityBlockedShown?'收起已屏蔽':'查看已屏蔽')+'（'+fmt(n)+'）';
}
async function loadQualityBlocked(more){
  var box=document.getElementById('qualityBlockedBox');if(!box)return;
  var seq=++qualityBlockedSeq;
  try{
    var d=await api('/panel/api/quality/blocked?start='+(more?qualityBlockedList.length:0)+(qualityBlockedSearch?'&q='+encodeURIComponent(qualityBlockedSearch):''));
    if(seq!==qualityBlockedSeq)return;
    qualityBlockedList=more?qualityBlockedList.concat(d.items):d.items;
    qualityBlockedTotal=d.total;
    renderQualityBlocked();
  }catch(e){if(seq===qualityBlockedSeq)box.innerHTML='<div class="empty">加载失败：'+esc(e.message)+'</div>';}
}
function renderQualityBlocked(){
  var card=document.getElementById('qualityBlockedCard');if(card)card.classList.toggle('collapsed',!qualityBlockedShown);
  var box=document.getElementById('qualityBlockedBox');if(!box)return;
  if(!qualityBlockedShown){box.innerHTML='';return;}
  var rows=qualityBlockedList.map(function(it){
    var t=new Date(it.probedAt),p=function(n){return String(n).padStart(2,'0');};
    var meta=(it.year?it.year+' · ':'')+it.width+'×'+it.height+'（等效 '+it.effWidth+'）'+(it.remarks?' · '+esc(it.remarks):'')+' · '+(t.getMonth()+1)+'月'+t.getDate()+'日 '+p(t.getHours())+':'+p(t.getMinutes())+' 屏蔽';
    return '<div class="tmdb-result"><div class="tmdb-result-main"><div class="tmdb-result-name"><a href="javascript:void(0)" onclick="openItemDetail('+Number(it.vodId)+')">'+esc(it.name)+'</a></div><div class="tmdb-result-meta">'+meta+'</div></div><div class="tmdb-result-actions"><button class="ghost sm" type="button" onclick="unblockQuality('+Number(it.vodId)+',this)">放出来</button></div></div>';
  }).join('');
  box.innerHTML=(qualityBlockedSearch?'<p class="hint">搜索「'+esc(qualityBlockedSearch)+'」找到 '+fmt(qualityBlockedTotal)+' 条 · <a href="javascript:void(0)" onclick="clearQualityBlockedSearch()">清除搜索</a></p>':'')+'<div class="quality-blocked">'+(rows||'<div class="empty">'+(qualityBlockedSearch?'没有找到已屏蔽的「'+esc(qualityBlockedSearch)+'」':'没有被屏蔽的条目')+'</div>')+(qualityBlockedList.length<qualityBlockedTotal?'<div class="more"><button type="button" class="ghost" onclick="this.disabled=true;loadQualityBlocked(true)">加载更多</button></div>':'')+'</div>';
}
async function unblockQuality(vodId,btn){
  if(btn)btn.disabled=true;
  try{
    var d=await api('/panel/api/quality/unblock',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});
    if(d&&d.quality&&state)state.quality=d.quality;
    qualityBlockedList=qualityBlockedList.filter(function(it){return Number(it.vodId)!==Number(vodId);});
    qualityBlockedTotal=Math.max(0,qualityBlockedTotal-1);
    renderQualityBlocked();
    syncQualityToggleBtn();
    toast('已放出来，播放器列表里会重新出现','ok');
  }catch(e){if(btn)btn.disabled=false;toast(e.message,'err');}
}
function renderTmdbResults(items){
  var box=document.getElementById('tmdbResults');if(!box)return;
  items=items||[];
  if(!items.length){box.innerHTML='<div class="empty">'+(tmdbSearched?'没有搜到，换个关键词试试':'搜索后会在这里显示结果')+'</div>';return;}
  var enabled=!!(state&&state.tmdb&&state.tmdb.enabled);
  box.innerHTML=items.map(function(it){
    var cur=it.current;
    var curText=cur?('TMDB '+esc(cur.tmdbId)+' · '+(cur.source==='manual'?'手动':'自动')):'未匹配';
    return '<div class="tmdb-result"><div class="tmdb-result-main"><div class="tmdb-result-name">'+esc(it.name)+'</div><div class="tmdb-result-meta">'+esc(it.typeName||tmdbTypeLabel(it.type))+' · '+esc(it.year||'—')+' · '+curText+'</div></div><div class="tmdb-result-actions"><button class="ghost sm js-tmdb-auto" type="button" data-id="'+esc(it.vodId)+'" data-name="'+esc(it.name)+'" '+(enabled?'':'disabled')+'>自动匹配</button><button class="ghost sm js-tmdb-manual" type="button" data-id="'+esc(it.vodId)+'" data-name="'+esc(it.name)+'" '+(enabled?'':'disabled')+'>'+(cur?'改 ID':'指定 ID')+'</button>'+(cur?'<button class="danger sm js-tmdb-clear" type="button" data-id="'+esc(it.vodId)+'" data-name="'+esc(it.name)+'">清除</button>':'')+'</div></div>';
  }).join('');
  document.querySelectorAll('.js-tmdb-auto').forEach(function(btn){btn.addEventListener('click',function(){autoTmdb(btn.dataset.id,btn.dataset.name,btn);});});
  document.querySelectorAll('.js-tmdb-manual').forEach(function(btn){btn.addEventListener('click',function(){manualTmdb(btn.dataset.id,btn.dataset.name);});});
  document.querySelectorAll('.js-tmdb-clear').forEach(function(btn){btn.addEventListener('click',function(){clearTmdb(btn.dataset.id,btn.dataset.name);});});
}
function updateTmdbResult(vodId,match){
  for(var i=0;i<tmdbResults.length;i++)if(Number(tmdbResults[i].vodId)===Number(vodId)){
    if(match)tmdbResults[i].current={tmdbId:String(match.tmdbId),mediaType:match.mediaType,season:match.season,source:match.source||'auto',title:match.title||''};
    else tmdbResults[i].current=null;
    break;
  }
}
async function saveTmdbKey(e){
  e.preventDefault();
  var input=document.getElementById('tmdbKey'),btn=document.getElementById('tmdbKeyBtn');
  var key=input?input.value.trim():'';
  if(!key){toast('请先填写 TMDB API Key','err');if(input)input.focus();return;}
  btn.disabled=true;btn.textContent='验证中…';
  try{await api('/panel/api/tmdb/config',{method:'POST',body:JSON.stringify({apiKey:key})});await main();toast('TMDB API Key 已保存','ok');}
  catch(ex){toast(ex.message,'err');btn.disabled=false;btn.textContent='保存 Key';}
}
async function toggleTmdb(checked){
  var input=document.getElementById('tmdbKey');
  var key=input?input.value.trim():'';
  try{var body={enabled:!!checked};if(checked&&key)body.apiKey=key;await api('/panel/api/tmdb/config',{method:'POST',body:JSON.stringify(body)});await main();toast(checked?'TMDB 聚合匹配已开启':'TMDB 聚合匹配已关闭',checked?'ok':'');}
  catch(ex){toast(ex.message,'err');await main();}
}
async function retryTmdbOne(vodId,btn){
  if(btn){btn.disabled=true;btn.textContent='重试中…';}
  try{
    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});
    toast('已匹配 TMDB '+d.match.tmdbId,'ok');await main();
  }catch(ex){toast(ex.message,'err');if(btn){btn.disabled=false;btn.textContent='重试';}await main();}
}
async function retryTmdbFailed(){
  try{await api('/panel/api/tmdb/failed/retry',{method:'POST',body:'{}'});toast('已开始重试失败条目','ok');await main();setTimeout(main,2500);}
  catch(ex){toast(ex.message,'err');}
}
async function stopTmdbRetry(){
  try{await api('/panel/api/tmdb/failed/stop',{method:'POST',body:'{}'});toast('已请求停止重试','ok');await main();}
  catch(ex){toast(ex.message,'err');}
}
async function startTmdbFull(){
  var full=(state&&state.tmdb&&state.tmdb.full)||{};
  try{await api('/panel/api/tmdb/full/start',{method:'POST',body:JSON.stringify({reset:!!full.done})});await main();toast(full.done?'已重新开始全量匹配':'全量匹配已启动','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function stopTmdbFull(){
  try{await api('/panel/api/tmdb/full/stop',{method:'POST'});toast('已请求停止全量，当前条目处理完就停','ok');await main();}
  catch(ex){toast(ex.message,'err');}
}
async function searchTmdb(e){
  e.preventDefault();
  var input=document.getElementById('tmdbSearch'),btn=document.getElementById('tmdbSearchBtn');
  var q=input?input.value.trim():'';
  tmdbQuery=q;
  if(!q){tmdbResults=[];tmdbSearched=false;renderTmdbResults(tmdbResults);return;}
  btn.disabled=true;btn.textContent='搜索中…';
  try{var d=await api('/panel/api/tmdb/search?q='+encodeURIComponent(q));tmdbResults=d.items||[];tmdbSearched=true;renderTmdbResults(tmdbResults);}
  catch(ex){toast(ex.message,'err');if(input)input.focus();}
  finally{btn.disabled=false;btn.textContent='搜索';}
}
async function autoTmdb(vodId,name,btn){
  if(btn){btn.disabled=true;btn.textContent='匹配中…';}
  try{
    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});
    updateTmdbResult(vodId,d.match);await main();toast('「'+(name||'')+'」已匹配 TMDB '+d.match.tmdbId,'ok');
  }catch(ex){toast(ex.message,'err');if(btn){btn.disabled=false;btn.textContent='自动匹配';}}
}
async function manualTmdb(vodId,name){
  var id=await openModal({title:'指定 TMDB ID',desc:'为「'+(name||'')+'」填写 TMDB 数字 ID。会自动判断电影或剧集；填错可重新修改。',input:true,inputType:'text',label:'TMDB ID',placeholder:'例如 12345',emptyMsg:'TMDB ID 不能为空',okText:'匹配'});
  if(id===null)return;
  try{
    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId),tmdbId:String(id).trim()})});
    updateTmdbResult(vodId,d.match);await main();toast('已指定 TMDB '+d.match.tmdbId,'ok');
  }catch(ex){toast(ex.message,'err');}
}
async function clearTmdb(vodId,name){
  var ok=await openModal({title:'清除 TMDB 匹配',desc:'清除「'+(name||'')+'」的 TMDB ID 后，它不会再参与 Forward / Rex 聚合。',okText:'清除',danger:true});
  if(!ok)return;
  try{await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId),clear:true})});updateTmdbResult(vodId,null);await main();toast('已清除 TMDB 匹配','ok');}
  catch(ex){toast(ex.message,'err');}
}
var updState=null,updTimer=null,updPolling=false;
function stopUpdTimer(){if(updTimer){clearInterval(updTimer);updTimer=null;}}
function renderUpdateCard(u){
  var box=document.getElementById('updateCardBody');if(!box)return;
  u=u||{};updState=u;
  var running=!!u.running,ok=u.ok,pct=Math.max(0,Math.min(100,Number(u.percent||0)));
  var available=!!u.available&&!running;
  var cls=running?'running':(ok===true?'ok':(ok===false?'err':''));
  var tag=running?('更新中 '+pct+'%'):(ok===true?'已更新':(ok===false?(u.rolledBack?'已回滚':'更新失败'):(available?'有新版':(u.latest?'已是最新':'未检查'))));
  var tagCls=running?'warn':(ok===true?'ok':(ok===false?'err':(available?'warn':'')));
  var msg=u.message||(running?'正在更新…':(ok===true?'更新成功':(ok===false?'更新失败':(u.checkError?'检查更新失败':(available?'发现新版本，可以更新':(u.latest?'当前已是最新版本':'点击检查更新获取最新版本'))))));
  var ver='当前版本 <b>v'+esc(u.current||state&&state.version||'--')+'</b>';
  if(u.latest)ver+=' · 最新版本 <b>v'+esc(u.latest)+'</b>';
  if(u.checkedAt)ver+=' · 检查于 '+esc(when(new Date(u.checkedAt).toISOString()));
  if(u.checkError)ver+=' · <span style="color:var(--err)">检查失败：'+esc(u.checkError)+'</span>';
  var logs=(u.log||[]).slice(-30);
  var html='<div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.sync+'</span><div><h2>在线更新</h2><p class="card-sub">从 GitHub 拉取新版本</p></div></div><span class="tag '+tagCls+'">'+tag+'</span></div>'+
    '<div class="upd-top"><div class="upd-ver">'+ver+'</div></div>'+
    (cls?'<div class="upd-bar '+cls+'"><i style="width:'+pct+'%"></i></div>':'')+
    '<div class="upd-status"><span class="upd-msg">'+(running?'<span class="upd-mini-spin"></span>':'')+esc(msg)+'</span><span class="upd-pct">'+(running||ok===true||ok===false?pct+'%':'')+'</span></div>'+
    '<div class="upd-actions">'+
      '<button class="ghost" id="updCheckBtn" type="button" onclick="checkUpdate()" '+(running?'disabled':'')+'>检查更新</button>'+
      (running||available?'<button class="btn" id="updStartBtn" type="button" onclick="startUpdate(false)" '+(running?'disabled':'')+'>'+(running?'更新中…':'立即更新 v'+esc(u.latest))+'</button>':'')+
      (!running&&u.latest&&!available?'<button class="ghost" type="button" onclick="startUpdate(true)">重装最新版</button>':'')+
    '</div>'+
    (u.changelog?'<details class="upd-changelog"><summary>查看更新日志</summary><pre>'+esc(u.changelog)+'</pre></details>':'')+
    '<pre class="upd-log" id="updLog"'+(logs.length?'':' hidden')+'>'+esc(logs.join('\n'))+'</pre>'+
    '<p class="hint">更新在后台执行，可关闭页面；失败自动回滚。</p>';
  box.innerHTML=html;
  var tab=document.querySelector('[data-tab="system"]');if(tab)tab.classList.toggle('dot',available);
}
async function pollUpdate(){
  if(updPolling)return;updPolling=true;
  try{
    var u=await api('/panel/api/version');
    if(state)state.update=u;renderUpdateCard(u);
    if(u.running){try{localStorage.setItem('fakemby_update_pending','1');}catch(e){}}
    else{
      stopUpdTimer();try{localStorage.removeItem('fakemby_update_pending');}catch(e){}
      if(u.ok===false)toast(u.message||'更新失败','err');
    }
  }catch(e){
    if(updState&&updState.running)renderUpdateCard(Object.assign({},updState,{message:'服务正在重启，等待恢复后自动显示最新进度…'}));
  }finally{updPolling=false;}
}
function ensureUpdatePoll(){
  if(!updTimer)updTimer=setInterval(pollUpdate,1000);
  pollUpdate();
}
async function checkUpdate(){
  if(updState&&updState.running)return;
  var btn=document.getElementById('updCheckBtn');
  if(btn){btn.disabled=true;btn.innerHTML='<span class="upd-mini-spin"></span> 检查中…';}
  try{
    var u=await api('/panel/api/version?check=1');
    if(state)state.update=u;renderUpdateCard(u);
    toast(u.checkError?'检查失败：'+u.checkError:(u.available?'发现新版本 v'+u.latest:'已是最新版本'),u.checkError?'err':'ok');
    if(u.running)ensureUpdatePoll();
  }catch(e){toast(e.message||'检查失败','err');renderUpdateCard(updState||{});}
}
async function startUpdate(force){
  if(updState&&updState.running)return;
  if(!force){
    var ok=await openModal({title:'在线更新 FAKEMBY？',desc:'将下载最新版本并在后台重启服务。更新期间面板和播放器会短暂断开；可以关闭页面或锁屏，回来后自动显示真实进度，失败会自动回滚。',okText:'开始更新'});
    if(!ok)return;
  }
  try{localStorage.setItem('fakemby_update_pending','1');}catch(e){}
  var btn=document.getElementById('updStartBtn');
  if(btn){btn.disabled=true;btn.innerHTML='<span class="upd-mini-spin"></span> 启动中…';}
  try{
    var u=await api('/panel/api/update',{method:'POST',body:JSON.stringify({force:!!force})});
    if(state)state.update=u;renderUpdateCard(u);ensureUpdatePoll();toast('已开始后台更新','ok');
  }catch(e){
    try{localStorage.removeItem('fakemby_update_pending');}catch(_){}
    toast(e.message||'启动更新失败','err');renderUpdateCard(updState||{});
  }
}
function autoCheckUpdate(){
  if(updState&&updState.running)return;
  var ts=Number(updState&&updState.checkedAt||0);
  if(!updState||!ts||Date.now()-ts>6*3600000){
    api('/panel/api/version?check=1').then(function(u){if(state)state.update=u;renderUpdateCard(u);if(u.running)ensureUpdatePoll();}).catch(function(){});
  }
}
async function openDevices(userId,name){
  try{
    var d=await api('/panel/api/sessions');
    var rows=(d.items||[]).filter(function(s){return s.userId===userId;});
    document.getElementById('devicesTitle').textContent='登录设备 · '+(name||'');
    document.getElementById('devicesBody').innerHTML=(rows.length?rows.map(function(s){
      var meta=[s.client||'未知客户端',s.deviceName||'',s.ip||'',s.lastSeenAt?'最近活跃 '+when(new Date(s.lastSeenAt).toISOString()):'',s.expiresAt?'到期 '+when(new Date(s.expiresAt).toISOString()):''].filter(Boolean).join(' · ');
      return '<div class="device-row"><div class="device-main"><div class="device-name">'+esc(s.deviceName||s.client||'未知设备')+'</div><div class="device-meta">'+esc(meta)+'</div></div><div class="device-actions"><button class="danger sm js-kick-one" type="button" data-id="'+esc(s.id)+'">踢下线</button></div></div>';
    }).join(''):'<div class="empty">没有新版登录会话（旧版播放器凭证可通过下方“全部踢下线”失效）</div>')+
      '<div class="modal-actions" style="justify-content:space-between"><button class="danger" type="button" id="devicesKickAll">全部踢下线</button><button class="ghost" type="button" id="devicesCloseBtn">关闭</button></div>';
    document.getElementById('devicesMask').hidden=false;
    document.querySelectorAll('.js-kick-one').forEach(function(btn){btn.addEventListener('click',async function(){
      btn.disabled=true;
      try{await api('/panel/api/sessions/'+encodeURIComponent(btn.dataset.id),{method:'DELETE'});toast('已踢下线','ok');openDevices(userId,name);main();}
      catch(ex){toast(ex.message,'err');btn.disabled=false;}
    });});
    document.getElementById('devicesCloseBtn').onclick=function(){document.getElementById('devicesMask').hidden=true;};
    document.getElementById('devicesKickAll').onclick=async function(){
      if(!window.confirm('确定让「'+(name||'')+'」的所有设备（含旧版登录凭证）全部下线？'))return;
      try{var r=await api('/panel/api/users/'+encodeURIComponent(userId)+'/sessions',{method:'DELETE'});document.getElementById('devicesMask').hidden=true;toast('已踢下线 '+(r.revoked||0)+' 个会话，旧凭证同时失效','ok');main();}
      catch(ex){toast(ex.message,'err');}
    };
  }catch(ex){toast(ex.message,'err');}
}
document.addEventListener('visibilitychange',function(){
  if(document.hidden)return;
  var pending=false;try{pending=localStorage.getItem('fakemby_update_pending')==='1';}catch(e){}
  if(pending||(updState&&updState.running))ensureUpdatePoll();
});
async function main(){
  var st;
  try{st=await api('/panel/api/status');}catch(e){return loginView(e.message==='请先登录面板'?'':(e.message||''));}
  state=st;
  var libs=Object.entries(st.sync.libraries||{});
  var running=!!st.sync.running;
  var total=fmt(st.sync.totalItems);
  var syncErr=!running&&st.sync.lastStats&&st.sync.lastStats.error||'';
  var allDone=libs.every(function(p){return p[1]&&p[1].fullSyncDone;});
  var syncTag=running?'同步进行中':(syncErr?'同步失败':(allDone?'已就绪':'未完成'));
  var syncCls=syncErr?'err':(running||!allDone?'warn':'ok');
  var last=esc(when(st.sync.lastSyncAt));
  var max=Math.max.apply(null,[1].concat(libs.map(function(p){return p[1].count||0;})));
  var libRows=libs.map(function(p){
    var l=p[1],done=l.fullSyncDone;
    return '<div class="lib-row"><span class="lib-name">'+esc(p[0])+'<i style="width:'+Math.round((l.count||0)*100/max)+'%"></i></span><span class="lib-count">'+fmt(l.count)+'</span><span><span class="tag '+(done?'ok':'warn')+'">'+(done?'已全量':(l.nextPage||1)+'/'+(l.pagecount||'?'))+'</span></span><span class="lib-watermark">'+esc(l.watermark||'—')+'</span></div>';
  }).join('');
  var users=(st.users||[]).map(function(u){
    var initial=(u.username||'?').slice(0,1).toUpperCase();
    return '<div class="user-row"><div class="user-main"><span class="avatar">'+esc(initial)+'</span><div class="user-copy"><div class="user-name">'+esc(u.username)+'</div><div class="user-meta">创建于 '+esc(when(u.created_at))+' · '+(Number(u.sessions||0)?fmt(u.sessions)+' 个活跃登录设备':'无新版登录会话')+'</div></div></div><div class="user-actions"><button class="ghost sm js-devices" type="button" data-id="'+esc(u.id)+'" data-name="'+esc(u.username)+'">设备</button><button class="ghost sm js-reset" type="button" data-id="'+esc(u.id)+'" data-name="'+esc(u.username)+'">改密码</button><button class="danger sm js-del" type="button" data-id="'+esc(u.id)+'" data-name="'+esc(u.username)+'">删除</button></div></div>';
  }).join('');
  var today=st.sync.today||{added:0,updated:0};
  var addr=location.origin;
  function card(title,sub,extra,body){return '<section class="card"><div class="card-head"><div class="card-title"><div><h2>'+title+'</h2><p class="card-sub">'+sub+'</p></div></div>'+extra+'</div>'+body+'</section>';}
  function view(id,title,body){return '<div class="view" data-view="'+id+'"><div class="head"><h1>'+title+'</h1>'+(id==='home'?'<button class="btn js-sync" type="button" onclick="runSync()" '+(running?'disabled':'')+'>'+ICO.sync+(running?'同步中…':'立即同步')+'</button>':'')+'</div>'+body+'</div>';}
  var icons={home:ICO.server,today:ICO.plus,quality:ICO.shield,tmdb:ICO.tmdb,users:ICO.users,system:ICO.sync};
  var keep={};['nu','np','tmdbKey','todaySearchInput','qualityMinWidth','qualityBlockedSearchInput'].forEach(function(id){var el=document.getElementById(id);if(el&&el.value)keep[id]=el.value;});
  app.innerHTML='<div class="shell"><aside class="side"><div class="brand"><span class="brand-mark">'+ICO.play+'</span>FAKEMBY</div>'+
  '<nav class="nav">'+TABS.map(function(t){return '<a href="#'+t[0]+'" data-tab="'+t[0]+'">'+icons[t[0]]+'<span>'+t[1]+'</span></a>';}).join('')+'</nav>'+
  '<div class="side-foot"><span class="conn'+(running?' warn':'')+'"><i></i>'+(running?'同步中':'运行中')+'</span><button class="icon-btn" type="button" onclick="logout()" title="退出面板">'+ICO.logout+'</button></div></aside><main>'+
  view('home','概览',
    '<div class="nums"><div><span>条目总数</span><b>'+total+'</b></div><div><span>今日新增</span><b>'+fmt(today.added)+'</b></div><div><span>今日更新</span><b>'+fmt(today.updated)+'</b></div></div>'+
    '<section class="card addr"><div><span class="card-sub">播放器里添加的服务器地址</span><code>'+esc(addr)+'</code></div><button class="ghost" type="button" onclick="copyAddr()">复制</button></section>'+
    card('媒体库','上次同步 '+last+' · 每 '+fmt(st.sync.intervalMin)+' 分钟增量','<span class="tag '+syncCls+'">'+syncTag+'</span>',
      '<div class="lib-list"><div class="lib-row lib-head"><span>名称</span><span class="lib-count">条数</span><span>状态</span><span class="lib-watermark">水位线</span></div>'+libRows+'</div><p class="form-msg err" id="syncMsg">'+(syncErr?'上次同步失败：'+esc(syncErr):'')+'</p>'))+
  view('today',todayTitle(),'<div class="today-search"><input id="todaySearchInput" type="search" enterkeyhint="search" autocomplete="off" placeholder="搜索本地已匹配的影视…" value="'+esc(todaySearch)+'" oninput="onTodaySearchInput(this.value)"></div><div id="todayBox"><div class="empty">加载中…</div></div><button class="ball" id="todayBall" type="button" onclick="switchToday()" title="切换到'+(todayMatched?'今日入库':'今日匹配入库')+'" aria-label="切换到'+(todayMatched?'今日入库':'今日匹配入库')+'">'+ICO.sync+'<span>'+(todayMatched?'入库':'匹配')+'</span></button>')+
  view('quality','画质',qualityNums(st.quality)+qualityCard(st.quality)+'<div class="card'+(qualityBlockedShown?'':' collapsed')+'" id="qualityBlockedCard"><div class="card-head"><div class="card-title"><h2>已屏蔽列表</h2></div><button class="ghost sm" type="button" onclick="toggleQualityBlocked()">'+(qualityBlockedShown?'收起':'查看')+'已屏蔽（'+fmt((st.quality||{}).blocked||0)+'）</button></div><div class="quality-search"><input id="qualityBlockedSearchInput" type="search" enterkeyhint="search" autocomplete="off" placeholder="搜索已屏蔽的影视…" value="'+esc(qualityBlockedSearch)+'" oninput="onQualityBlockedSearchInput(this.value)"></div><div id="qualityBlockedBox"></div></div>')+
  view('tmdb','匹配',tmdbCard(st.tmdb))+
  view('users','账号',
    card('播放账号','在播放器里用这些账号登录','<span class="tag">'+(st.users||[]).length+' 个</span>',users?'<div class="user-list">'+users+'</div>':'<div class="empty">还没有账号</div>')+
    card('新建账号','密码至少 6 位','','<form class="form-grid" onsubmit="addUser(event)"><label class="field"><span>用户名</span><input id="nu" required></label><label class="field"><span>密码</span><input id="np" type="password" autocomplete="new-password" minlength="6" required></label><button class="btn" id="addUserBtn" type="submit">创建</button></form><p class="form-msg err" id="uerr"></p>'))+
  view('system','系统',
    card('服务器名称','显示在播放器的服务器列表里','','<form class="setting-row" onsubmit="saveServerName(event)"><label class="field"><input id="serverNameInput" maxlength="64" value="'+esc(st.serverName||'')+'"></label><button class="btn" id="saveNameBtn" type="submit">保存</button></form><p class="form-msg" id="nameMsg"></p>')+
    '<section class="card" id="updateCard"><div id="updateCardBody"></div></section>'+
    card('运行日志','每 5 秒刷新','<label class="check"><input type="checkbox" onchange="errOnly=this.checked;loadLogs()" '+(errOnly?'checked':'')+'>只看异常</label><button class="ghost sm" type="button" onclick="loadLogs()">刷新</button>','<div class="upd-log" id="logBox">加载中…</div>'))+
  '</main></div>'+
  '<div class="modal-mask" id="modalMask" hidden><div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modalTitle"><h3 id="modalTitle"></h3><p id="modalDesc"></p><label class="field" id="modalField" hidden><span id="modalLabel">新密码</span><input id="modalInput" type="password" autocomplete="new-password" placeholder="至少 6 位"></label><p class="form-msg err" id="modalErr"></p><div class="modal-actions"><button class="ghost" id="modalCancel" type="button">取消</button><button class="btn" id="modalOk" type="button">确认</button></div></div></div>'+
  '<div class="modal-mask" id="devicesMask" hidden><div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="devicesTitle" style="width:min(100%,460px)"><h3 id="devicesTitle">登录设备</h3><div id="devicesBody" style="margin-top:10px"></div></div></div>'+
  '<div class="modal-mask" id="detailMask" hidden><div class="modal-card detail-card" role="dialog" aria-modal="true" aria-labelledby="detailTitle"><button class="icon-btn detail-close" type="button" id="detailCloseBtn" onclick="closeDetail()" aria-label="关闭">×</button><div id="detailBody"><div class="empty">加载中…</div></div><div class="detail-actions"><button class="ghost" type="button" onclick="closeDetail()">关闭</button></div></div></div>'+
  '<div class="toast" id="toast"></div>';
  Object.keys(keep).forEach(function(id){var el=document.getElementById(id);if(el)el.value=keep[id];});
  bindUserActions();
  showTab();
  clearTimeout(syncTimer);if(running)syncTimer=setTimeout(refreshWhenIdle,5000);
  loadLogs();
  updState=st.update||{};renderUpdateCard(updState);
  var updPending=false;try{updPending=localStorage.getItem('fakemby_update_pending')==='1';}catch(e){}
  if(updState.running||updPending)ensureUpdatePoll();else autoCheckUpdate();
  if(tmdbSearched)renderTmdbResults(tmdbResults);
}
document.addEventListener('click',function(e){var dm=document.getElementById('devicesMask');if(dm&&e.target===dm)dm.hidden=true;});
function copyAddr(){var v=location.origin;if(navigator.clipboard)navigator.clipboard.writeText(v).then(function(){toast('已复制');},function(){toast('复制失败，请手动复制','err');});else toast('HTTP 下无法自动复制，请手动选中','err');}
var logTimer=null,errOnly=false,syncTimer=null;
var todayType=0,todayList=[],todaySeq=0,todayMatched=false,todayCache={};
var todaySearch='',todaySearchTimer=null;
function loadTodayOrSearch(more){if(todaySearch)loadTodaySearch(more);else loadToday(more);}
function onTodaySearchInput(v){
  todaySearch=String(v||'').trim();
  clearTimeout(todaySearchTimer);
  if(!todaySearch){todayType=0;loadToday();return;}
  todaySearchTimer=setTimeout(function(){loadTodaySearch(false);},300);
}
function clearTodaySearch(){
  todaySearch='';var inp=document.getElementById('todaySearchInput');if(inp)inp.value='';
  todayType=0;loadToday();
}
async function loadTodaySearch(more){
  var box=document.getElementById('todayBox');if(!box)return;
  var seq=++todaySeq;
  if(!more)box.classList.add('switching');
  try{
    var d=await api('/panel/api/matched/search?q='+encodeURIComponent(todaySearch)+'&type='+todayType+'&start='+(more?todayList.length:0));
    if(seq!==todaySeq)return;
    renderToday(d,more);
  }catch(e){box.classList.remove('switching');if(seq===todaySeq)box.innerHTML='<div class="empty">加载失败：'+esc(e.message)+'</div>';}
}
function todayTitle(){return todayMatched?'今日匹配入库':'今日入库';}
function switchToday(){
  todayMatched=!todayMatched;todayType=0;todayList=[];
  var next=todayMatched?'今日入库':'今日匹配入库';
  document.querySelector('[data-view="today"] h1').textContent=todayTitle();
  var ball=document.getElementById('todayBall');ball.querySelector('span').textContent=todayMatched?'入库':'匹配';ball.setAttribute('aria-label','切换到'+next);ball.title='切换到'+next;
  document.getElementById('todayBox').innerHTML='<div class="empty">加载中…</div>';
  window.scrollTo(0,0);loadTodayOrSearch();
}
function renderToday(d,more){
  var box=document.getElementById('todayBox');if(!box)return;
  todayList=more?todayList.concat(d.items):d.items;
  var all=d.libraries.reduce(function(n,l){return n+l.count;},0);
  var chips=[{type:0,name:'全部',count:all}].concat(d.libraries).map(function(l){
    return '<button type="button" data-type="'+Number(l.type)+'" class="ghost sm'+(l.type===todayType?' on':'')+'" aria-pressed="'+(l.type===todayType)+'" onclick="todayType='+Number(l.type)+';loadTodayOrSearch()">'+esc(l.name)+' '+fmt(l.count)+'</button>';
  }).join('');
  var cards=todayList.map(function(it){
    var t=new Date(it.addedAt),p=function(n){return String(n).padStart(2,'0');};
    return '<figure class="poster" data-vod="'+Number(it.vodId)+'" role="button" tabindex="0" aria-label="查看 '+esc(it.name)+'"><div><span>'+esc(it.name)+'</span>'+(d.keySet?'<img loading="lazy" alt="" src="/panel/api/poster/'+Number(it.vodId)+'" onerror="this.remove()">':'')+'</div>'+
      '<figcaption><b title="'+esc(it.name)+'">'+esc(it.name)+'</b><small>'+'<em style="font-style:normal">'+(it.year?esc(it.year)+' · ':'')+'</em>'+esc(it.remarks||'')+'<em style="font-style:normal"> · '+p(t.getHours())+':'+p(t.getMinutes())+'</em></small></figcaption></figure>';
  }).join('');
  var cls=d.total===1?' solo':(d.total===2?' few':'');
  box.innerHTML=(d.keySet?'':'<p class="hint">还没有配置 TMDB API Key，到<a href="#tmdb">匹配</a>页填写后即可显示海报。</p>')+
    (todaySearch?'<p class="hint">搜索「'+esc(todaySearch)+'」找到 '+fmt(d.total)+' 条已匹配 · <a href="javascript:void(0)" onclick="clearTodaySearch()">清除搜索</a></p>':'')+
    '<div class="chips">'+chips+'</div>'+
    (cards?'<div class="posters'+cls+'">'+cards+'</div>':'<div class="empty">'+(todaySearch?'没有找到已匹配的「'+esc(todaySearch)+'」':(todayMatched?'今天还没有匹配到的影视':'今天还没有新入库的影视'))+'</div>')+
    (todayList.length<d.total?'<div class="more"><button type="button" class="ghost" onclick="this.disabled=true;loadTodayOrSearch(true)">加载更多</button></div>':'');
  requestAnimationFrame(function(){box.classList.remove('switching');});
}
async function loadToday(more){
  var box=document.getElementById('todayBox');if(!box)return;
  var seq=++todaySeq;
  var key=(todayMatched?1:0)+':'+todayType;
  if(!more){
    /* 点筛选先立刻高亮、不等网络；旧列表先淡出，新列表淡入；60 秒内切回来直接用缓存 */
    box.querySelectorAll('.chips button').forEach(function(b){var on=Number(b.dataset.type)===todayType;b.classList.toggle('on',on);b.setAttribute('aria-pressed',String(on));});
    box.classList.add('switching');
    var hit=todayCache[key];
    if(hit&&Date.now()-hit.at<60000){if(seq===todaySeq)renderToday(hit.d,false);return;}
  }
  try{
    var d=await api('/panel/api/today?matched='+(todayMatched?1:0)+'&type='+todayType+'&start='+(more?todayList.length:0));
    if(seq!==todaySeq)return;
    if(!more)todayCache[key]={at:Date.now(),d:d};
    renderToday(d,more);
  }catch(e){box.classList.remove('switching');if(seq===todaySeq)box.innerHTML='<div class="empty">加载失败：'+esc(e.message)+'</div>';}
}
function detailHtml(d){
  var rows=[];
  function row(k,v){if(v!==''&&v!==null&&v!==undefined&&v!==0)rows.push('<div><span>'+esc(k)+'</span><b title="'+esc(String(v))+'">'+esc(String(v))+'</b></div>');}
  row('媒体库',d.typeName||'');
  row('年份',d.year||'');
  row('评分',d.score||'');
  row('类型',d.class||'');
  row('主演',d.actor||'');
  row('导演',d.director||'');
  row('地区',d.area||'');
  row('语言',d.lang||'');
  row('集数',d.total?('共 '+d.total+' 集'):'');
  row('状态',d.serial?(d.isend?'已完结':'连载中'):'');
  if(d.tmdb)row('TMDB',d.tmdb.title+(d.tmdb.year?' ('+d.tmdb.year+')':''));
  row('入库时间',d.addedAt?new Date(d.addedAt).toLocaleString('zh-CN',{hour12:false}):'');
  var sub=d.sub?'<p class="detail-sub">'+esc(d.sub)+'</p>':'';
  var rem=d.remarks?'<p class="detail-rem">'+esc(d.remarks)+'</p>':'';
  return '<div class="detail-top"><div class="detail-poster">'+(d.poster?'<img src="/panel/api/poster/'+Number(d.vodId)+'" alt="" onerror="this.remove()">':'')+'<span>'+esc(d.name)+'</span></div>'+
    '<div class="detail-head"><h3 id="detailTitle">'+esc(d.name)+'</h3>'+(d.en?'<p class="detail-en">'+esc(d.en)+'</p>':'')+sub+rem+'</div></div>'+
    (rows.length?'<div class="detail-meta">'+rows.join('')+'</div>':'');
}
async function openItemDetail(vodId){
  var mask=document.getElementById('detailMask');if(!mask)return;
  var body=document.getElementById('detailBody');
  body.innerHTML='<div class="empty">加载中…</div>';
  mask.hidden=false;mask.classList.remove('closing');mask.classList.add('open');
  try{
    var d=await api('/panel/api/item/'+Number(vodId));
    if(mask.hidden)return;
    body.innerHTML=detailHtml(d);
  }catch(e){if(!mask.hidden)body.innerHTML='<div class="empty">加载失败：'+esc(e.message)+'</div>';}
  var c=document.getElementById('detailCloseBtn');if(c)c.focus();
}
function closeDetail(){
  var mask=document.getElementById('detailMask');if(!mask||mask.hidden)return;
  mask.classList.remove('open');mask.classList.add('closing');
  setTimeout(function(){mask.hidden=true;mask.classList.remove('closing');},150);
}
document.addEventListener('click',function(e){
  var dm=document.getElementById('detailMask');
  if(dm&&e.target===dm){closeDetail();return;}
  var f=e.target.closest?e.target.closest('.poster[data-vod]'):null;
  if(f)openItemDetail(Number(f.dataset.vod));
});
document.addEventListener('keydown',function(e){
  if(e.key==='Escape')closeDetail();
  if((e.key==='Enter'||e.key===' ')&&e.target&&e.target.classList&&e.target.classList.contains('poster')&&e.target.dataset.vod){
    e.preventDefault();openItemDetail(Number(e.target.dataset.vod));
  }
});
var TABS=[['home','概览'],['today','今日入库'],['quality','画质'],['tmdb','匹配'],['users','账号'],['system','系统']];
function showTab(){
  var cur=location.hash.slice(1);if(!TABS.some(function(t){return t[0]===cur;}))cur='home';
  document.querySelectorAll('[data-view]').forEach(function(v){v.classList.toggle('on',v.dataset.view===cur);});
  document.querySelectorAll('[data-tab]').forEach(function(a){a.classList.toggle('on',a.dataset.tab===cur);});
  var box=document.getElementById('todayBox');
  if(cur==='today'&&box&&!box.dataset.loaded){box.dataset.loaded='1';loadTodayOrSearch();}
  if(cur==='quality'){
    var qb=document.getElementById('qualityBlockedBox');
    if(qb){
      if(!qualityBlockedShown&&!qualityBlockedAutoDone){qualityBlockedAutoDone=true;qualityBlockedShown=true;loadQualityBlocked(false);syncQualityToggleBtn();}
      else renderQualityBlocked();
    }
  }
}
window.addEventListener('hashchange',function(){var b=document.getElementById('todayBox');if(b)delete b.dataset.loaded;showTab();window.scrollTo(0,0);});
function refreshWhenIdle(){
  var a=document.activeElement,busy=(a&&a.tagName==='INPUT')||document.querySelector('.modal-mask:not([hidden])')||document.hidden;
  if(busy)syncTimer=setTimeout(refreshWhenIdle,5000);else main();
}
async function loadLogs(){
  var box=document.getElementById('logBox');if(!box)return;
  try{
    var d=await api('/panel/api/logs');
    var lines=(d.items||[]).filter(function(it){return !errOnly||it.level!=='log';}).map(function(it){
      var t=new Date(it.at);var p=function(n){return String(n).padStart(2,'0');};
      return p(t.getHours())+':'+p(t.getMinutes())+':'+p(t.getSeconds())+' '+it.text;
    });
    box.textContent=lines.length?lines.join(String.fromCharCode(10)):'暂无日志';
    box.scrollTop=box.scrollHeight;
  }catch(e){box.textContent='日志加载失败：'+e.message;}
  clearTimeout(logTimer);
  logTimer=setTimeout(function(){if(document.hidden){logTimer=setTimeout(loadLogs,5000);}else loadLogs();},5000);
}
function bindUserActions(){
  document.querySelectorAll('.js-devices').forEach(function(btn){btn.addEventListener('click',function(){openDevices(btn.dataset.id,btn.dataset.name);});});
  document.querySelectorAll('.js-reset').forEach(function(btn){btn.addEventListener('click',function(){resetPw(btn.dataset.id,btn.dataset.name);});});
  document.querySelectorAll('.js-del').forEach(function(btn){btn.addEventListener('click',function(){delUser(btn.dataset.id,btn.dataset.name);});});
}
var modalResolve=null;
function toast(msg,type){
  var el=document.getElementById('toast');if(!el)return;
  el.textContent=msg;el.className='toast show '+(type||'');
  clearTimeout(toast._t);toast._t=setTimeout(function(){el.className='toast '+(type||'');},2200);
}
function openModal(opts){
  return new Promise(function(resolve){
    modalResolve=resolve;
    var mask=document.getElementById('modalMask');
    var field=document.getElementById('modalField');
    var input=document.getElementById('modalInput');
    var err=document.getElementById('modalErr');
    var ok=document.getElementById('modalOk');
    document.getElementById('modalTitle').textContent=opts.title||'';
    document.getElementById('modalDesc').textContent=opts.desc||'';
    document.getElementById('modalLabel').textContent=opts.label||'新密码';
    err.textContent='';
    ok.textContent=opts.okText||'确认';
    ok.className=opts.danger?'danger':'btn';
    if(opts.input){field.hidden=false;input.value='';input.placeholder=opts.placeholder||'';input.minLength=opts.minLength||0;input.type=opts.inputType||'password';input.autocomplete=opts.inputType==='text'?'off':'new-password';}
    else field.hidden=true;
    mask.hidden=false;
    document.getElementById('modalCancel').onclick=function(){closeModal(null);};
    mask.onclick=function(e){if(e.target===mask)closeModal(null);};
    ok.onclick=function(){
      if(opts.input){
        var v=input.value;
        if(!v){err.textContent=opts.emptyMsg||'内容不能为空';input.focus();return;}
        if(opts.minLength&&v.length<opts.minLength){err.textContent='密码至少 '+opts.minLength+' 位';input.focus();return;}
        closeModal(v);
      }else closeModal(true);
    };
    if(opts.input)setTimeout(function(){input.focus();},30);
  });
}
function closeModal(value){
  var mask=document.getElementById('modalMask');if(mask)mask.hidden=true;
  var r=modalResolve;modalResolve=null;if(r)r(value);
}
async function addUser(e){
  e.preventDefault();
  var username=document.getElementById('nu').value.trim();
  var password=document.getElementById('np').value;
  var btn=document.getElementById('addUserBtn');
  var err=document.getElementById('uerr');
  err.textContent='';
  if(!username||!password){err.textContent='用户名和密码不能为空';return;}
  btn.disabled=true;btn.textContent='创建中…';
  try{await api('/panel/api/users',{method:'POST',body:JSON.stringify({username:username,password:password})});await main();}
  catch(ex){err.textContent=ex.message;btn.disabled=false;btn.textContent='创建账号';}
}
async function delUser(id,name){
  var ok=await openModal({title:'删除账号',desc:'删除「'+name+'」后，该账号将无法再登录播放器。',okText:'删除',danger:true});
  if(!ok)return;
  try{await api('/panel/api/users/'+encodeURIComponent(id),{method:'DELETE'});await main();toast('账号已删除','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function resetPw(id,name){
  var pw=await openModal({title:'修改密码',desc:'为「'+name+'」设置新的播放器登录密码。',input:true,label:'新密码',placeholder:'至少 6 位',emptyMsg:'新密码不能为空',okText:'保存',minLength:6});
  if(pw===null)return;
  try{await api('/panel/api/users/'+encodeURIComponent(id)+'/password',{method:'POST',body:JSON.stringify({password:pw})});toast('密码已修改，该账号需重新登录播放器','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function runSync(){
  var btn=document.querySelector('.js-sync');
  var msg=document.getElementById('syncMsg');
  if(btn){btn.disabled=true;btn.innerHTML=ICO.sync+' 同步中…';}
  if(msg)msg.textContent='';
  try{await api('/panel/api/sync',{method:'POST'});setTimeout(main,1200);}
  catch(ex){if(msg)msg.textContent=ex.message;if(btn){btn.disabled=false;btn.innerHTML=ICO.sync+' 立即同步';}}
}
async function saveServerName(e){
  e.preventDefault();
  var input=document.getElementById('serverNameInput');
  var btn=document.getElementById('saveNameBtn');
  var msg=document.getElementById('nameMsg');
  var name=input.value.trim();
  msg.className='form-msg';msg.textContent='';
  if(!name){msg.textContent='服务器名称不能为空';msg.classList.add('err');input.focus();return;}
  btn.disabled=true;btn.textContent='保存中…';
  try{
    var d=await api('/panel/api/server-name',{method:'POST',body:JSON.stringify({serverName:name})});
    if(state)state.serverName=d.serverName;
    
    input.value=d.serverName;msg.textContent='已保存，客户端重新连接后可见';msg.classList.add('ok');
  }catch(ex){msg.textContent=ex.message;msg.classList.add('err');}
  finally{btn.disabled=false;btn.textContent='保存名称';}
}
async function logout(){try{await api('/panel/api/logout',{method:'POST'});}catch(e){}loginView();}
main();
