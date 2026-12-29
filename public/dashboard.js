// 看板（/check 的图形界面，I-14 + I-17 改版）：数据全部来自 /check 同一
// 数据层；本页可登录、可切班；学生详情用抽屉面板，不再用 alert。
const $ = (id) => document.getElementById(id);
const VERDICT_TEXT = { correct: '达到要求', wrong: '未达到', partial: '部分达到', unjudgeable: '暂无法判断' };
let classId = '';
let currentAssignment = null;
let nameByStudent = new Map();
let loadEpoch=0, drawerEpoch=0, drawerTarget=null;
const gradingEdits=new Map();
let reviewRows=[],priorityRows=[],matrixRows=[],matrixGoalIds=new Map(),reviewPage=1,priorityPage=1,matrixPage=1;
function resetRosterPages(){reviewPage=priorityPage=matrixPage=1;reviewRows=[];priorityRows=[];matrixRows=[];$('reviewQuery').value='';$('reviewFilter').value='all';for(const id of ['studentReviewPager','priorityPager','matrixPager']){$(id).hidden=true;$(id).innerHTML='';}}


// Subviews share the same assignment response. Switching is DOM visibility
// only: no fetch, no rerender, no change to class/assignment, filters, pagination,
// or the student's grading drawer.
const DASHBOARD_TABS=[
  {tab:'dashboardTabReview',panel:'dashboardPanelReview'},
  {tab:'dashboardTabItems',panel:'dashboardPanelItems'},
  {tab:'dashboardTabLearning',panel:'dashboardPanelLearning'}
];
let activeDashboardTab=0;
function showDashboardTab(index){
  activeDashboardTab=index;
  const ready=!$('dashboardTabs').hidden;
  DASHBOARD_TABS.forEach(({tab,panel},i)=>{
    const selected=i===index;
    $(tab).setAttribute('aria-selected',String(selected));
    $(tab).tabIndex=selected?0:-1;
    $(panel).hidden=!ready||!selected;
  });
}
function setDashboardAvailable(available,emptyHtml=''){
  $('dashboardTabs').hidden=!available;
  $('dashboardWorkspace').hidden=!available;
  $('statRow').hidden=!available;
  $('boardEmpty').hidden=available||!emptyHtml;
  $('boardEmpty').innerHTML=emptyHtml;
  showDashboardTab(activeDashboardTab);
}
DASHBOARD_TABS.forEach(({tab},i)=>{
  $(tab).onclick=()=>showDashboardTab(i);
  $(tab).onkeydown=event=>{
    let next;
    if(event.key==='ArrowRight')next=(i+1)%DASHBOARD_TABS.length;
    else if(event.key==='ArrowLeft')next=(i+DASHBOARD_TABS.length-1)%DASHBOARD_TABS.length;
    else if(event.key==='Home')next=0;
    else if(event.key==='End')next=DASHBOARD_TABS.length-1;
    else return;
    event.preventDefault();
    showDashboardTab(next);
    $(DASHBOARD_TABS[next].tab).focus();
  };
});

async function boot() {
  const shell = await hsInitShell('dashboard');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  const params=new URLSearchParams(location.search),requested=params.get('classId')||'',requestedAssignment=params.get('assignmentId');
  classId=hsMountClassScope($('taskClassScope'),shell.classes,{preferredId:requested,onChange:id=>{classId=id;void loadAssignments();}});
  if((params.has('classId')&&!shell.classes.some(c=>c.id===requested))||(params.has('assignmentId')&&!requested)){
    $('boardWrap').hidden=false;$('assignmentSelect').disabled=true;$('exportBtn').disabled=true;
    setDashboardAvailable(false,'<div class="empty"><div class="big">链接中的班级无效或不可访问</div>请重新选择班级，或<a href="/dashboard.html">打开普通看板</a>。</div>');return;
  }
  await loadAssignments(requestedAssignment);
}

async function loadAssignments(requestedAssignment=null) {
  const requestedClass=classId,epoch=++loadEpoch;
  ++drawerEpoch;drawerTarget=null;
  currentAssignment=null;
  setDashboardAvailable(false);
  resetRosterPages();
  document.body.classList.remove('drawer-open');
  $('studentReviewList').innerHTML='';
  $('priorityList').innerHTML='';
  $('pendingList').innerHTML='';
  $('matrixWrap').innerHTML='';$('statRow').innerHTML='';$('itemList').innerHTML='';$('progressText').textContent='';$('progressBar').style.width='0%';
  $('assignmentSelect').innerHTML='';$('assignmentSelect').disabled=true;$('exportBtn').disabled=true;
  if (!classId) { $('boardWrap').hidden = false; $('statRow').innerHTML = ''; setDashboardAvailable(false,'<div class="empty"><div class="big">请选择班级</div>选择本页班级后查看作业。<div class="act"><a class="btn" href="/classes.html">去班级管理</a></div></div>'); return; }
  let assignments;
  try{({assignments}=await hsApi(`/api/teacher/assignments?classId=${encodeURIComponent(requestedClass)}`));}
  catch(e){if(epoch===loadEpoch&&requestedClass===classId){$('boardWrap').hidden=false;setDashboardAvailable(false,'<div class="empty"><div class="big">读取作业失败</div>'+hsEsc(e.message)+'。请重新选择班级或刷新。</div>');}return;}
  if(epoch!==loadEpoch||requestedClass!==classId)return;
  const sel = $('assignmentSelect');
  sel.innerHTML = assignments.map((a) => `<option value="${a.id}">${hsEsc(a.title)}${a.unit ? ` · ${hsEsc(a.unit)}` : ''}</option>`).join('');
  sel.disabled=!assignments.length;$('exportBtn').disabled=true;
  sel.onchange = () => {if(sel.value)void load(sel.value);};
  if(requestedAssignment!==null&&!assignments.some(a=>a.id===requestedAssignment)){
    sel.innerHTML='<option value="" disabled>请选择作业</option>'+sel.innerHTML;sel.value='';
    $('boardWrap').hidden=false;setDashboardAvailable(false,'<div class="empty"><div class="big">指定作业无效或不属于该班级</div>请重新选择作业。</div>');return;
  }
  if (!assignments.length) {
    $('boardWrap').hidden = false;
    $('statRow').innerHTML = '';
    setDashboardAvailable(false,'<div class="empty"><div class="big">这个班还没有已发布的作业</div>在会话里用 /build 出题、/assign 发布，第一份作业会出现在这里。<div class="act"><a class="btn" href="/teacher.html">去会话出题</a></div></div>');
    $('matrixWrap').innerHTML = '';
    return;
  }
  const desired=requestedAssignment??assignments[0].id;sel.value=desired;await load(desired);
}

function renderSummaryStrip(summary,pct,pendingTotal){
  return `<div class="summary-submission"><div class="summary-main"><span class="summary-label">提交进度</span><span class="summary-ratio">已交 <strong>${summary.submittedCount}</strong><span class="summary-separator"> / </span>应交 <b>${summary.recipientCount}</b> 人</span><span class="summary-rate">完成率 ${pct}%</span></div><div class="summary-track" role="progressbar" aria-label="提交完成率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${Math.max(0,Math.min(100,pct))}%"></span></div></div><div class="summary-queue"><div class="summary-metric" title="已收答、尚无判断"><span class="summary-label">待批改</span><strong>${pendingTotal}</strong><span class="summary-unit">份作答</span></div><div class="summary-metric" title="暂无法判断，需教师先看"><span class="summary-label">优先核对</span><strong>${summary.priorityReview.length}</strong><span class="summary-unit">份</span></div></div>`;
}
async function load(assignmentId,{preserveDrawer=false}={}) {
  const epoch=++loadEpoch, intendedClass=classId,previous=currentAssignment;
  if(!preserveDrawer){
    ++drawerEpoch;drawerTarget=null;currentAssignment=null;$('exportBtn').disabled=true;$('boardWrap').hidden=false;
    document.body.classList.remove('drawer-open');$('drawerBody').innerHTML='';
    $('statRow').innerHTML='';$('studentReviewList').innerHTML='';$('priorityList').innerHTML='';$('pendingList').innerHTML='';$('matrixWrap').innerHTML='';$('itemList').innerHTML='';
    setDashboardAvailable(false,'<div class="empty">正在加载作业…</div>');
  }
  let data;
  try{data=await hsApi(`/api/teacher/dashboard?classId=${encodeURIComponent(intendedClass)}&assignmentId=${encodeURIComponent(assignmentId)}`);}
  catch(e){
    if(epoch!==loadEpoch||intendedClass!==classId)return;
    if(!preserveDrawer){currentAssignment=null;const sel=$('assignmentSelect');if(!sel.querySelector('option[value=""]'))sel.innerHTML='<option value="" disabled>请选择作业</option>'+sel.innerHTML;sel.value='';setDashboardAvailable(false,'<div class="empty"><div class="big">读取作业失败</div>'+hsEsc(e.message)+'。请重新选择作业。</div>');}
    else throw e;
    return;
  }
  if(epoch!==loadEpoch||intendedClass!==classId) return;
  if(previous!==assignmentId)resetRosterPages();
  currentAssignment = assignmentId;$('exportBtn').disabled=false;
  const placeholder=$('assignmentSelect').querySelector('option[value=""]');placeholder?.remove();
  $('boardWrap').hidden = false;
  const { summary, submissions, learning } = data;
  nameByStudent = new Map(submissions.map((s) => [s.studentId, s.displayName]));
  const pct = summary.recipientCount ? Math.round((summary.submittedCount / summary.recipientCount) * 100) : 0;
  const pendingTotal = summary.items.reduce((n, i) => n + (i.pending || 0), 0);
  $('statRow').innerHTML = renderSummaryStrip(summary,pct,pendingTotal);

  $('progressBar').style.width = `${pct}%`;
  $('progressText').textContent = `已交 ${summary.submittedCount} / 应交 ${summary.recipientCount}（${pct}%）`
    + (summary.dueAt ? ` · 截止 ${hsFormatDate(summary.dueAt)}` : '')
    + (summary.expired ? ' · 已过期' : '');
  const pending = submissions.filter((s) => s.status === 'not_submitted');
  $('pendingList').innerHTML = pending.length
    ? pending.map((s) => `<span class="chip amber">${hsEsc(s.displayName)} 未交</span>`).join('')
    : '<span class="chip blue">全员已交</span>';

  reviewRows=[...submissions].sort((a,b)=>(b.pendingCount+b.reviewCount)-(a.pendingCount+a.reviewCount));renderReviewRows();
  priorityRows=summary.priorityReview;renderPriorityRows();

  const list = $('itemList');
  list.innerHTML = '';
  for (const item of summary.items) {
    const card = document.createElement('div');
    card.className = 'card';
    const wrongCount = item.groups.reduce((n, g) => n + g.count, 0);
    card.innerHTML = `
      <div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap">
        <strong style="font-size:16px">第 ${item.ordinal} 题</strong>
        <span class="chip blue plain">作答 ${item.answeredCount}</span>
        ${item.blank ? `<span class="chip plain">空白 ${item.blank}</span>` : ''}
        ${item.pending ? `<span class="chip amber plain">待判断 ${item.pending}</span>` : ''}
        ${item.unjudgeable ? `<span class="chip red plain">暂无法判断 ${item.unjudgeable}</span>` : ''}
        <span style="flex:1"></span><span class="faint">错因分组 ${item.groups.length} 组</span>
      </div>
      <p style="margin:8px 0 2px;white-space:pre-wrap">${hsEsc(item.prompt)}</p>`;
    for (const g of item.groups) {
      const det = document.createElement('details');
      det.className = 'cause';
      const sum = document.createElement('summary');
      sum.textContent = `${g.cause || '相同原答'} —— ${g.count} 人`;
      det.appendChild(sum);
      for (const rep of g.representatives) {
        const row = document.createElement('div');
        row.className = 'rep-answer';
        const grow = document.createElement('div');
        grow.className = 'grow';
        grow.innerHTML = `<div class="faint">${hsEsc(nameByStudent.get(rep.studentId) || '')}</div><div></div>`;
        grow.querySelector('div:last-child').textContent = rep.text;
        const btn = document.createElement('button');
        btn.className = 'secondary small';
        btn.textContent = '看该生详情';
        btn.onclick = () => openStudent(rep.studentId);
        row.append(grow, btn);
        det.appendChild(row);
      }
      card.appendChild(det);
    }
    if (!item.groups.length) {
      const p = document.createElement('p');
      p.className = 'muted'; p.style.margin = '6px 0 0';
      p.textContent = '暂无达到分组条件的错答；请查看学生作答与批改名单。';
      card.appendChild(p);
    }
    list.appendChild(card);
  }

  // 学情矩阵
  matrixRows=learning.students;matrixGoalIds=new Map();
  for(const student of matrixRows)for(const g of student.goals)matrixGoalIds.set(g.goalId,g.goalName);
  renderMatrixRows();
  setDashboardAvailable(true);
}

function renderMatrixRows(){
  const goalIds=matrixGoalIds,view=hsPageSlice(matrixRows,matrixPage);matrixPage=view.page;
  const wrap = $('matrixWrap');
  if (!matrixRows.length || !goalIds.size) {
    wrap.innerHTML = '<span class="muted">尚无学情数据。</span>';
    $('matrixPager').hidden=true;return;
  }
  const table = document.createElement('table');
  table.className = 'tbl';
  const head = document.createElement('tr');
  head.innerHTML = '<th>学生</th>' + [...goalIds.values()].map((n) => `<th>${hsEsc(n)}</th>`).join('');
  const thead = document.createElement('thead'); thead.appendChild(head); table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const s of view.rows) {
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    nameTd.innerHTML = `<strong></strong>`;
    nameTd.querySelector('strong').textContent = nameByStudent.get(s.studentId) || s.studentId.slice(0, 8);
    tr.appendChild(nameTd);
    for (const gid of goalIds.keys()) {
      const g = s.goals.find((x) => x.goalId === gid);
      const td = document.createElement('td');
      if (!g) td.innerHTML = '<span class="matrix-cell none">—</span>';
      else if (g.score === null) td.innerHTML = `<span class="matrix-cell none">空 · ${hsEsc(g.state)}</span>`;
      else {
        const cls = g.score >= 80 ? 'hi' : g.score >= 50 ? 'mid' : 'lo';
        td.innerHTML = `<span class="matrix-cell ${cls}">${g.score} · ${hsEsc(g.state)}</span>`;
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.replaceChildren(table);
  hsRenderPager($('matrixPager'),view,page=>{matrixPage=page;renderMatrixRows()});
}

function renderReviewRows(){
 const reviewList=$('studentReviewList');reviewList.innerHTML='';const query=$('reviewQuery').value.trim().toLowerCase(),filter=$('reviewFilter').value;
 const filtered=reviewRows.filter(s=>(!query||(s.displayName+' '+(s.username||'')).toLowerCase().includes(query))&&(!filter||filter==='all'||(filter==='pending'?(s.pendingCount+s.reviewCount)>0:filter==='submitted'?s.status!=='not_submitted':s.status==='not_submitted')));
 const view=hsPageSlice(filtered,reviewPage);reviewPage=view.page;
  for(const s of view.rows) {
    const row=document.createElement('div');row.className='rep-answer';
    const grow=document.createElement('div');grow.className='grow';
    const name=document.createElement('strong');name.textContent=s.displayName;
    const meta=document.createElement('div');meta.className='muted';
    meta.textContent='变体 '+s.variantKey+' · '+(s.status==='not_submitted'?'未交':('已交 · 待批 '+s.pendingCount+' · 待核对 '+s.reviewCount+' · 已判 '+s.judgedCount));
    grow.append(name,meta);
    const button=document.createElement('button');button.className='secondary small';
    button.textContent='查看作答';
    button.setAttribute('data-review-student',s.studentId);
    button.onclick=()=>openStudent(s.studentId);
    row.append(grow,button);reviewList.appendChild(row);
  }
  if(!view.total)reviewList.textContent=reviewRows.length?'没有匹配学生。':'暂无收件人。';
  hsRenderPager($('studentReviewPager'),view,page=>{reviewPage=page;renderReviewRows()});
}
function renderPriorityRows(){
 const view=hsPageSlice(priorityRows,priorityPage);priorityPage=view.page;
  const pri = $('priorityList');
  if (!view.total) pri.innerHTML = '<span class="muted">无待核对作答。</span>';
  else {
    pri.innerHTML = '';
    for (const p of view.rows) {
      const row = document.createElement('div');
      row.className = 'rep-answer';
      row.innerHTML = `<div class="grow"></div>`;
      row.querySelector('.grow').textContent = p.text || '（空白作答）';
      const tag = document.createElement('span');
      tag.className = 'chip red plain'; tag.textContent = '暂无法判断';
      row.appendChild(tag);
      const button=document.createElement('button');button.className='secondary small';
      button.textContent='核对该生作答';
      button.onclick=()=>openStudent(p.studentId);
      row.appendChild(button);
      pri.appendChild(row);
    }
  }

  hsRenderPager($('priorityPager'),view,page=>{priorityPage=page;renderPriorityRows()});
}

$('reviewQuery').oninput=$('reviewFilter').onchange=()=>{reviewPage=1;renderReviewRows()};

function appendPastRounds(card,rounds,current) {
  const previous=rounds.filter(r=>r.submissionId!==current?.submissionId);
  if(!previous.length)return;
  const details=document.createElement('details');
  const summary=document.createElement('summary');summary.textContent='历史轮次（'+previous.length+'，仅供查看）';details.appendChild(summary);
  for(const r of previous){
    const line=document.createElement('div');line.className='muted';
    line.textContent=(r.kind==='revision'?'订正':'首次提交')+' · '+new Date(r.receivedAt).toLocaleString()+' · '+(r.judgment?VERDICT_TEXT[r.judgment.verdict]:'待判断')+'\n'+(r.text||'（空白）');
    line.style.whiteSpace='pre-wrap';details.appendChild(line);
  }
  card.appendChild(details);
}
const sameDrawer=target=>!!drawerTarget&&drawerTarget.classId===target.classId&&drawerTarget.assignmentId===target.assignmentId&&drawerTarget.studentId===target.studentId;
const gradingKey=(target,answerId)=>JSON.stringify([target.classId,target.assignmentId,target.studentId,answerId]);
async function postJudgment(path,body){
  const res=await fetch(path,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${hsToken()}`},body:JSON.stringify(body)});
  const data=await res.json().catch(()=>({}));
  if(!res.ok){const e=new Error(data.error||'请求失败 '+res.status);e.status=res.status;throw e;}
  return data;
}
async function refreshGrading(target,refreshBoard=true){
  if(classId!==target.classId||currentAssignment!==target.assignmentId)return;
  if(refreshBoard)try{await load(target.assignmentId,{preserveDrawer:true});}catch(e){hsToast('判分已提交，但看板刷新失败，请重新查看。');}
  if(sameDrawer(target)&&classId===target.classId&&currentAssignment===target.assignmentId)await openStudent(target.studentId);
}
async function openStudent(studentId) {
  if(!currentAssignment)return;
  const epoch=++drawerEpoch, intendedClass=classId, intendedAssignment=currentAssignment;
  const target={classId:intendedClass,assignmentId:intendedAssignment,studentId};drawerTarget=target;
  const name = nameByStudent.get(studentId) || '学生';
  $('drawerName').textContent = name;
  $('drawerAvatar').textContent = name.slice(0, 1);
  $('drawerMeta').textContent = '';
  $('drawerBody').innerHTML = '<span class="muted">加载中…</span>';
  document.body.classList.add('drawer-open');
  try {
    const detail = await hsApi(`/api/teacher/student-detail?classId=${classId}&studentId=${studentId}&assignmentId=${currentAssignment}`);
    if(epoch!==drawerEpoch||classId!==intendedClass||currentAssignment!==intendedAssignment) return;
    const body = $('drawerBody');
    body.innerHTML = '';
    const v = document.createElement('div');
    v.innerHTML = `<span class="chip violet plain">TA 的卷面变体：${hsEsc(detail.variantKey)}</span>`;
    body.appendChild(v);
    for (const item of detail.items) {
      const card = document.createElement('div');
      card.className = 'card';
      card.style.padding = '14px 16px';
      const last = item.currentRound;
      let html = `<div style="font-weight:600">第 ${item.paperOrdinal??item.ordinal} 题</div><div class="muted" style="margin:2px 0 8px;white-space:pre-wrap">${hsEsc(item.prompt)}</div>`;
      if(item.referenceAnswer)html+=`<div class="muted" style="margin:4px 0 10px">教师参考答案：${hsEsc(item.referenceAnswer)}</div>`;
      if (!last) html += '<span class="muted">当前轮未作答</span>';
      else {
        html += `<div class="answer-text" style="background:#fafafc;border:1px solid var(--line);border-radius:10px;padding:10px 12px;white-space:pre-wrap"></div>`;
        card.innerHTML = html;
        card.querySelector('.answer-text').textContent = last.text || '（空白）';
        const meta = document.createElement('div');
        meta.style.marginTop = '8px';
        if (last.judgment) {
          meta.innerHTML = `<span class="verdict-${last.judgment.verdict}">${hsEsc(VERDICT_TEXT[last.judgment.verdict] ?? last.judgment.verdict)}</span>`
            + (last.judgment.cause ? `<span class="muted"> —— ${hsEsc(last.judgment.cause)}</span>` : '')
            + (last.judgment.source === 'teacher' ? ' <span class="chip plain">教师改判</span>' : '')
            + (last.corrections?.length ? `<div class="faint" style="margin-top:4px">更正链：${last.corrections.map((c) => `${hsEsc(VERDICT_TEXT[c.verdict] ?? c.verdict)}（${hsEsc(c.reason || '无说明')}）`).join(' → ')}</div>` : '');
        } else meta.innerHTML = '<span class="muted">待批改</span>';
        card.appendChild(meta);
        if (last.answerId) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap';
          const sel = document.createElement('select');
          sel.innerHTML = '<option value="correct">正确</option><option value="partial">部分正确</option><option value="wrong">错误</option><option value="unjudgeable">暂无法判断</option>';
          const judgmentId=last.judgment?.id??null;
          const key=gradingKey(target,last.answerId);
          let state=gradingEdits.get(key);
          if(!state||(!state.dirty&&!state.pending&&!state.conflict)){
            state={verdict:last.judgment?.verdict||'correct',reason:'',expectedJudgmentId:judgmentId,dirty:false,pending:false,conflict:false,needsRefresh:false};
          }else if(!state.pending){
            if(state.expectedJudgmentId!==judgmentId)state.conflict=true;
            state.needsRefresh=false;
          }
          const isFirstJudge=!last.judgment;
          const inp = document.createElement('input');
          inp.placeholder=isFirstJudge?'判分说明（非正确结论必填）':'改判原因';
          inp.style.flex='1';inp.style.minWidth='120px';
          const btn=document.createElement('button');btn.className='secondary';
          const note=document.createElement('div');note.className='muted';note.setAttribute('role','status');
          row.setAttribute('data-answer-id',last.answerId);
          function reflect(){
            sel.value=state.verdict;inp.value=state.reason;
            sel.disabled=inp.disabled=state.pending;btn.disabled=state.pending||state.needsRefresh;
            btn.textContent=state.pending?'保存中…':state.conflict?'核对后采用当前判定':isFirstJudge?'手判':'改判';
            note.textContent=state.conflict?'当前判定已变化，原输入已保留。请核对上方判定，确认新基线后再提交。':state.pending?'等待服务器确认':'';
            note.hidden=!note.textContent;
          }
          function keep(){if(state.pending)return;state.verdict=sel.value;state.reason=inp.value;state.dirty=true;gradingEdits.set(key,state);}
          sel.onchange=keep;inp.oninput=inp.onchange=keep;
          reflect();
          btn.onclick=async()=>{
            if(epoch!==drawerEpoch||!sameDrawer(target)||classId!==target.classId||currentAssignment!==target.assignmentId||btn.disabled||state.pending)return;
            keep();
            if(state.conflict){
              // This click only re-anchors the visible draft to the newly read
              // judgment. A subsequent explicit click is required to write.
              state.expectedJudgmentId=judgmentId;state.conflict=false;state.needsRefresh=false;reflect();return;
            }
            state.pending=true;reflect();
            const path=isFirstJudge?'/api/teacher/judge':'/api/teacher/correct';
            const body={answerId:last.answerId,classId:target.classId,verdict:state.verdict,expectedJudgmentId:state.expectedJudgmentId,[isFirstJudge?'cause':'reason']:state.reason.trim()};
            try{
              await postJudgment(path,body);
              if(gradingEdits.get(key)===state)gradingEdits.delete(key);
              hsToast(isFirstJudge?'已手判':'已改判');
              await refreshGrading(target);
            }catch(e){
              state.pending=false;
              if(e.status===409){state.conflict=true;state.needsRefresh=true;gradingEdits.set(key,state);hsToast('判定已变更，原输入已保留，请重新核对。');if(epoch===drawerEpoch)reflect();await refreshGrading(target,false);}
              else{hsToast((isFirstJudge?'手判':'改判')+'失败：'+e.message);if(epoch===drawerEpoch)reflect();else if(sameDrawer(target))await refreshGrading(target,false);}
            }
          };
          row.append(sel,inp,btn,note);
          card.appendChild(row);
        }
        appendPastRounds(card,item.rounds,last);
        body.appendChild(card);
        continue;
      }
      card.innerHTML = html;
      appendPastRounds(card,item.rounds,last);
      body.appendChild(card);
    }
  } catch (e) { if(epoch!==drawerEpoch)return; $('drawerBody').innerHTML = `<span class="error">${hsEsc(e.message)}</span>`; }
}
// 成绩导出（I-35）：服务端按看板同口径生成 CSV，前端只负责带 token 下载
$('exportBtn').onclick = async () => {
  if (!currentAssignment) { hsToast('先选择作业'); return; }
  try {
    const res = await fetch(`/api/teacher/dashboard-export?classId=${encodeURIComponent(classId)}&assignmentId=${encodeURIComponent(currentAssignment)}`, {
      headers: { authorization: `Bearer ${hsToken()}` },
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '成绩导出.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { hsToast(`导出失败：${e.message}`); }
};
$('drawerClose').onclick = () => {++drawerEpoch;drawerTarget=null;document.body.classList.remove('drawer-open');};
$('drawerVeil').onclick = () => {++drawerEpoch;drawerTarget=null;document.body.classList.remove('drawer-open');};

boot();
