// 作业页（I-17 新增）：已发布作业列表 + 详情（题目快照、逐题统计、收件人状态）。
// 数据来自 /api/teacher/assignments 与看板同一数据层，不另算口径。
const $ = (id) => document.getElementById(id);
let classId = '',listEpoch=0,detailEpoch=0;
let selectedId = new URLSearchParams(location.search).get('assignmentId');
let rosterPage=1,rosterQuery='',rosterFilter='all',assignmentPage=1,assignmentCache=[];

async function boot() {
  const shell = await hsInitShell('assignments');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  const requested=new URLSearchParams(location.search).get('classId')||'';
  classId=hsMountClassScope($('taskClassScope'),shell.classes,{preferredId:requested,onChange:id=>{classId=id;load();}});
  $('wrap').hidden = false;
  await load();
}

async function load() {
  const scope=classId,epoch=++listEpoch;++detailEpoch;rosterPage=1;rosterQuery='';rosterFilter='all';assignmentPage=1;assignmentCache=[];
  $('detail').innerHTML='<div class="empty">请选择作业查看详情。</div>';
  const list = $('list');list.innerHTML='';
  if (!classId) {
    
    list.innerHTML = '<div class="empty"><div class="big">请选择班级</div>选择本页班级后查看作业。<div class="act"><a class="btn" href="/classes.html">去班级管理</a></div></div>';
    return;
  }
  
  const { assignments } = await hsApi(`/api/teacher/assignments?classId=${scope}`);
  if(epoch!==listEpoch||scope!==classId)return;
  if (!assignments.length) {
    list.innerHTML = '<div class="empty"><div class="big">还没有已发布的作业</div>在会话里用 /build 出题、/assign 发布。<div class="act"><a class="btn" href="/teacher.html">去会话出题</a></div></div>';
    return;
  }
  assignmentCache=assignments;
  if(selectedId){const index=assignments.findIndex(a=>a.id===selectedId);if(index>=0)assignmentPage=Math.floor(index/10)+1;}
  renderAssignmentList(scope,epoch);
  if(selectedId){const a=assignments.find(x=>x.id===selectedId);if(a)await openDetail(a);}
}
function renderAssignmentList(scope,epoch) {
  const list=$('list');list.innerHTML='';
  const page=hsPageSlice(assignmentCache,assignmentPage);assignmentPage=page.page;
  for (const a of page.rows) {
    const row = document.createElement('div');
    row.className = 'row-item';
    if (a.id === selectedId) row.style.borderColor = 'var(--accent)';
    row.innerHTML = `
      <div class="avatar ${a.status === 'published' ? '' : 'amber'}">作</div>
      <div class="grow"><div class="title"></div>
      <div class="muted">${hsEsc(a.unit || '未分单元')} · 发布于 ${hsEsc((a.published_at || '').slice(0, 10))}${a.due_at ? ` · 截止 ${hsEsc(hsFormatDate(a.due_at))}` : ''}</div></div>
      ${a.expired ? '<span class="chip red">已过期</span>' : ''}
      <span class="chip ${a.status === 'published' ? 'blue' : 'amber'}">${a.status === 'published' ? '已发布' : hsEsc(a.status)}</span>`;
    row.querySelector('.title').textContent = a.title;
    row.onclick = () => {if(epoch===listEpoch&&scope===classId){openDetail(a);renderAssignmentList(scope,epoch);}};
    list.appendChild(row);
  }
  const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','作业列表分页');list.appendChild(pager);hsRenderPager(pager,page,next=>{assignmentPage=next;renderAssignmentList(scope,epoch);});
}

async function openDetail(a) {
  const scope=classId,epoch=++detailEpoch;
  if(selectedId!==a.id){rosterPage=1;rosterQuery='';rosterFilter='all';}
  selectedId = a.id;
  document.querySelectorAll('#list .row-item').forEach((r) => { r.style.borderColor = ''; });
  const box = $('detail');
  box.innerHTML = '<div class="card"><span class="muted">加载中…</span></div>';
  try {
    const data = await hsApi(`/api/teacher/dashboard?classId=${classId}&assignmentId=${a.id}`);
    if(epoch!==detailEpoch||scope!==classId)return;
    const { summary, submissions } = data;
    const pct = summary.recipientCount ? Math.round((summary.submittedCount / summary.recipientCount) * 100) : 0;
    const itemsHtml = summary.items.map((it) => `
      <tr><td class="num">${it.ordinal}</td><td style="white-space:pre-wrap">${hsEsc(it.prompt)}</td>
      <td class="num">${it.answeredCount}</td><td class="num">${it.blank}</td>
      <td class="num">${it.pending}</td><td class="num">${it.unjudgeable}</td></tr>`).join('');
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px">
        <div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap">
          <h2 style="font-size:20px">${hsEsc(a.title)}</h2>
          <span class="chip blue plain">${hsEsc(a.unit || '')}</span>
          <span style="flex:1"></span>
          <a class="action-link" href="/dashboard.html?classId=${encodeURIComponent(scope)}&assignmentId=${encodeURIComponent(a.id)}">在看板里讲评 →</a>
        </div>
        <div class="muted">发布于 ${hsEsc(hsFormatDate(a.published_at))}${a.due_at ? ` · 截止 ${hsEsc(hsFormatDate(a.due_at))}` : ''}</div>
        ${a.expired ? '<div style="margin-top:8px"><span class="chip red">已过期，不再接受首次提交</span></div>' : ''}
        <div style="display:flex;gap:8px;align-items:center;margin-top:10px">
          <span class="chip ${a.revision_open ? 'blue' : ''} plain">订正${a.revision_open ? '开放中' : '未开放'}</span>
          <button class="secondary" id="revToggle">${a.revision_open ? '关闭订正' : '开放订正'}</button>
        </div>
        <div class="bar" style="margin:14px 0 6px"><div style="width:${pct}%"></div></div>
        <div class="muted">已交 ${summary.submittedCount} / 应交 ${summary.recipientCount}（${pct}%）· 优先核对 ${summary.priorityReview.length} 份</div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h3 style="font-size:16px">题目快照与逐题情况</h3>
        <div style="overflow-x:auto"><table class="tbl"><thead><tr><th>#</th><th>题面</th><th>作答</th><th>空白</th><th>待判断</th><th>暂无法判断</th></tr></thead>
        <tbody>${itemsHtml || '<tr><td colspan="6" class="muted">无题目</td></tr>'}</tbody></table></div>
      </div>
      <div class="card">
        <h3 style="font-size:16px">收件人（${submissions.length}）</h3>
        <div class="roster-filters"><input id="recipientQuery" type="search" placeholder="搜索学生" aria-label="搜索收件人"><select id="recipientFilter" aria-label="收件人状态"><option value="all">全部状态</option><option value="submitted">已提交</option><option value="not_submitted">未提交</option></select></div><table class="tbl"><thead><tr><th>学生</th><th>状态</th></tr></thead><tbody id="recipientRows"></tbody></table><nav id="recipientPager" class="roster-pager" aria-label="收件人分页" hidden></nav>
      </div>`;
    const renderRecipients=()=>{const filter=rosterFilter,query=rosterQuery.trim().toLowerCase(),view=hsPageSlice(submissions.filter(s=>(!query||(s.displayName+' '+(s.username||'')).toLowerCase().includes(query))&&(filter==='all'||(filter==='submitted'?s.status!=='not_submitted':s.status==='not_submitted'))),rosterPage);rosterPage=view.page;
      $('recipientRows').innerHTML=view.rows.map(s=>'<tr><td><strong>'+hsEsc(s.displayName)+'</strong></td><td><span class="chip '+(s.status==='not_submitted'?'amber':'blue')+'">'+(s.status==='not_submitted'?'未交':'已交')+'</span></td></tr>').join('')||'<tr><td colspan="2" class="muted">没有匹配收件人。</td></tr>';hsRenderPager($('recipientPager'),view,page=>{rosterPage=page;renderRecipients()});};
    $('recipientQuery').value=rosterQuery;$('recipientFilter').value=rosterFilter;$('recipientQuery').oninput=()=>{rosterQuery=$('recipientQuery').value;rosterPage=1;renderRecipients();};$('recipientFilter').onchange=()=>{rosterFilter=$('recipientFilter').value;rosterPage=1;renderRecipients();};renderRecipients();
    $('revToggle').onclick = async () => {
      try {
        const out = await hsApi(`/api/teacher/assignments/${a.id}/revision`, {
          method: 'POST', body: JSON.stringify({ open: !a.revision_open }),
        });
        a.revision_open = out.revisionOpen ? 1 : 0;
        hsToast(out.revisionOpen ? '订正已开放' : '订正已关闭');
        if(epoch===detailEpoch&&scope===classId)openDetail(a);
      } catch (e) { hsToast(`操作失败：${e.message}`); }
    };
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (e) {
    if(epoch!==detailEpoch||scope!==classId)return;
    box.innerHTML = `<div class="card"><span class="error">${hsEsc(e.message)}</span></div>`;
  }
}

boot();
