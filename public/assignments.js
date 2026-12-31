// 作业列表与详情是互斥页面；详情内部题目统计/收件人分别分页。
const $=id=>document.getElementById(id);
let classId='',listEpoch=0,detailEpoch=0,authorizedClasses=[];
let selectedId=new URLSearchParams(location.search).get('assignmentId');
let rosterPage=1,rosterQuery='',rosterFilter='all',assignmentPage=1,assignmentCache=[],itemPage=1,detailTab='items';
function writeRoute(id,replace=false){
  const url=new URL(location.href);
  if(classId)url.searchParams.set('classId',classId);else url.searchParams.delete('classId');
  if(id)url.searchParams.set('assignmentId',id);else url.searchParams.delete('assignmentId');
  if(url.href!==location.href)history[replace?'replaceState':'pushState'](null,'',url);
}
function showMode(detail){$('assignmentListHead').hidden=detail;$('assignmentListMode').hidden=detail;$('assignmentDetailMode').hidden=!detail;}
function mountScope(requested){classId=hsMountClassScope($('taskClassScope'),authorizedClasses,{preferredId:requested,onChange:id=>{classId=id;selectedId=null;writeRoute(null,true);load();}});}
async function boot(){
  const shell=await hsInitShell('assignments');
  if(!shell.loggedIn){hsRenderLogin($('gate'),boot);return;}
  $('gate').innerHTML='';
  authorizedClasses=shell.classes;mountScope(new URLSearchParams(location.search).get('classId')||'');
  $('wrap').hidden=false;await load();
}
function resetDetail(){rosterPage=1;rosterQuery='';rosterFilter='all';itemPage=1;detailTab='items';}
function renderPager(root,view,onChange){
  if(view.pages>1)hsRenderPager(root,view,onChange);else{root.hidden=true;root.innerHTML='';}
}
async function load(){
  const scope=classId,epoch=++listEpoch;++detailEpoch;resetDetail();assignmentPage=1;assignmentCache=[];showMode(false);
  $('detail').innerHTML='';const list=$('list');list.innerHTML='';
  if(!scope){list.innerHTML='<div class="empty"><div class="big">请选择班级</div>选择本页班级后查看作业。<div class="act"><a class="btn" href="/classes.html">去班级管理</a></div></div>';return;}
  list.innerHTML='<div class="empty">正在加载作业…</div>';
  try{
    const {assignments}=await hsApi('/api/teacher/assignments?classId='+encodeURIComponent(scope));
    if(epoch!==listEpoch||scope!==classId)return;
    if(!assignments.length){list.innerHTML='<div class="empty"><div class="big">还没有已发布的作业</div>在会话里用 /build 出题、/assign 发布。<div class="act"><a class="btn" href="/teacher.html">去会话出题</a></div></div>';selectedId=null;writeRoute(null,true);return;}
    assignmentCache=assignments;
    const index=selectedId?assignments.findIndex(a=>a.id===selectedId):-1;
    if(index>=0)assignmentPage=Math.floor(index/10)+1;
    renderAssignmentList(scope,epoch);
    if(index>=0)await openDetail(assignments[index]);else if(selectedId){selectedId=null;writeRoute(null,true);}
  }catch(e){if(epoch===listEpoch&&scope===classId)list.innerHTML='<div class="card"><span class="error">'+hsEsc(e.message)+'</span></div>';}
}
function renderAssignmentList(scope,epoch){
  const list=$('list');list.innerHTML='';
  const page=hsPageSlice(assignmentCache,assignmentPage);assignmentPage=page.page;
  for(const a of page.rows){
    const row=document.createElement('div');row.className='row-item';row.tabIndex=0;row.setAttribute('role','button');
    row.innerHTML='<div class="avatar '+(a.status==='published'?'':'amber')+'">作</div><div class="grow"><div class="title"></div><div class="muted">'+hsEsc(a.unit||'未分单元')+' · 发布于 '+hsEsc((a.published_at||'').slice(0,10))+(a.due_at?' · 截止 '+hsEsc(hsFormatDate(a.due_at)):'')+'</div></div>'+(a.expired?'<span class="chip red">已过期</span>':'')+'<span class="chip '+(a.status==='published'?'blue':'amber')+'">'+(a.status==='published'?'已发布':hsEsc(a.status))+'</span>';
    row.querySelector('.title').textContent=a.title;
    row.onclick=()=>{if(epoch===listEpoch&&scope===classId)openDetail(a);};
    row.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();row.click();}};
    list.appendChild(row);
  }
  if(page.pages>1){const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','作业列表分页');list.appendChild(pager);renderPager(pager,page,next=>{if(epoch!==listEpoch||scope!==classId)return;assignmentPage=next;renderAssignmentList(scope,epoch);});}
}
$('assignmentBack').onclick=()=>{++detailEpoch;selectedId=null;writeRoute(null);showMode(false);$('detail').innerHTML='';renderAssignmentList(classId,listEpoch);window.scrollTo(0,0);};
window.addEventListener('popstate',()=>{const query=new URLSearchParams(location.search);selectedId=query.get('assignmentId');mountScope(query.get('classId')||'');load();});
async function openDetail(a){
  const scope=classId,epoch=++detailEpoch;
  if(selectedId!==a.id)resetDetail();
  selectedId=a.id;writeRoute(a.id);showMode(true);window.scrollTo(0,0);
  const box=$('detail');box.innerHTML='<div class="card"><span class="muted">加载中…</span></div>';
  try{
    const data=await hsApi('/api/teacher/dashboard?classId='+encodeURIComponent(scope)+'&assignmentId='+encodeURIComponent(a.id));
    if(epoch!==detailEpoch||scope!==classId)return;
    const {summary,submissions}=data,pct=summary.recipientCount?Math.round(summary.submittedCount/summary.recipientCount*100):0;
    box.innerHTML='<div class="card assignment-detail-header"><div class="assignment-detail-title"><h2>'+hsEsc(a.title)+'</h2>'+(a.unit?'<span class="chip blue plain">'+hsEsc(a.unit)+'</span>':'')+'<span class="assignment-flex"></span><a class="action-link" href="/dashboard.html?classId='+encodeURIComponent(scope)+'&assignmentId='+encodeURIComponent(a.id)+'">打开讲评看板</a></div><div class="muted">发布于 '+hsEsc(hsFormatDate(a.published_at))+(a.due_at?' · 截止 '+hsEsc(hsFormatDate(a.due_at)):'')+'</div>'+(a.expired?'<div class="assignment-expired"><span class="chip red">已过期，不再接受首次提交</span></div>':'')+'<div class="assignment-revision"><span class="chip '+(a.revision_open?'blue':'')+' plain">订正'+(a.revision_open?'开放中':'未开放')+'</span><button class="secondary" id="revToggle">'+(a.revision_open?'关闭订正':'开放订正')+'</button></div><div class="bar" style="margin:14px 0 6px"><div style="width:'+pct+'%"></div></div><div class="muted">已交 '+summary.submittedCount+' / 应交 '+summary.recipientCount+'（'+pct+'%）· 优先核对 '+summary.priorityReview.length+' 份</div></div><div class="card assignment-detail-tabs"><div class="assignment-tab-group" role="group" aria-label="详情切换"><button type="button" id="assignmentItemsTab" aria-pressed="true">题目统计</button><button type="button" id="assignmentRecipientsTab" aria-pressed="false">收件人（'+submissions.length+'）</button></div><section id="assignmentItemsPanel"><div class="assignment-table-wrap"><table class="tbl"><thead><tr><th>#</th><th>题面</th><th>作答</th><th>空白</th><th>待判断</th><th>暂无法判断</th></tr></thead><tbody id="assignmentItemRows"></tbody></table></div><nav id="assignmentItemPager" class="roster-pager" aria-label="题目统计分页" hidden></nav></section><section id="assignmentRecipientsPanel" hidden><div class="roster-filters"><input id="recipientQuery" type="search" placeholder="搜索学生" aria-label="搜索收件人"><select id="recipientFilter" aria-label="收件人状态"><option value="all">全部状态</option><option value="submitted">已提交</option><option value="not_submitted">未提交</option></select></div><table class="tbl"><thead><tr><th>学生</th><th>状态</th></tr></thead><tbody id="recipientRows"></tbody></table><nav id="recipientPager" class="roster-pager" aria-label="收件人分页" hidden></nav></section></div>';
    const renderItems=()=>{const view=hsPageSlice(summary.items,itemPage);itemPage=view.page;$('assignmentItemRows').innerHTML=view.rows.map(it=>'<tr><td class="num">'+hsEsc(it.ordinal)+'</td><td style="white-space:pre-wrap">'+hsEsc(it.prompt)+'</td><td class="num">'+hsEsc(it.answeredCount)+'</td><td class="num">'+hsEsc(it.blank)+'</td><td class="num">'+hsEsc(it.pending)+'</td><td class="num">'+hsEsc(it.unjudgeable)+'</td></tr>').join('')||'<tr><td colspan="6" class="muted">无题目</td></tr>';renderPager($('assignmentItemPager'),view,next=>{itemPage=next;renderItems();});};
    const renderRecipients=()=>{const filter=rosterFilter,query=rosterQuery.trim().toLowerCase(),view=hsPageSlice(submissions.filter(s=>(!query||(s.displayName+' '+(s.username||'')).toLowerCase().includes(query))&&(filter==='all'||(filter==='submitted'?s.status!=='not_submitted':s.status==='not_submitted'))),rosterPage);rosterPage=view.page;
      $('recipientRows').innerHTML=view.rows.map(s=>'<tr><td><strong>'+hsEsc(s.displayName)+'</strong></td><td><span class="chip '+(s.status==='not_submitted'?'amber':'blue')+'">'+(s.status==='not_submitted'?'未交':'已交')+'</span></td></tr>').join('')||'<tr><td colspan="2" class="muted">没有匹配收件人。</td></tr>';renderPager($('recipientPager'),view,next=>{rosterPage=next;renderRecipients();});};
    const switchTab=tab=>{detailTab=tab;$('assignmentItemsTab').setAttribute('aria-pressed',String(tab==='items'));$('assignmentRecipientsTab').setAttribute('aria-pressed',String(tab==='recipients'));$('assignmentItemsPanel').hidden=tab!=='items';$('assignmentRecipientsPanel').hidden=tab!=='recipients';};
    $('assignmentItemsTab').onclick=()=>switchTab('items');$('assignmentRecipientsTab').onclick=()=>switchTab('recipients');
    $('recipientQuery').value=rosterQuery;$('recipientFilter').value=rosterFilter;$('recipientQuery').oninput=()=>{rosterQuery=$('recipientQuery').value;rosterPage=1;renderRecipients();};$('recipientFilter').onchange=()=>{rosterFilter=$('recipientFilter').value;rosterPage=1;renderRecipients();};
    renderItems();renderRecipients();switchTab(detailTab);
    $('revToggle').onclick=async()=>{const btn=$('revToggle');if(btn.disabled)return;btn.disabled=true;try{const out=await hsApi('/api/teacher/assignments/'+encodeURIComponent(a.id)+'/revision',{method:'POST',body:JSON.stringify({open:!a.revision_open})});a.revision_open=out.revisionOpen?1:0;hsToast(out.revisionOpen?'订正已开放':'订正已关闭');if(epoch===detailEpoch&&scope===classId)openDetail(a);}catch(e){hsToast('操作失败：'+e.message);}finally{if(epoch===detailEpoch&&scope===classId)btn.disabled=false;}};
  }catch(e){if(epoch!==detailEpoch||scope!==classId)return;box.innerHTML='<div class="card"><span class="error">'+hsEsc(e.message)+'</span></div>';}
}
boot();