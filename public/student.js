// 学生端（I-12 + I-17 改版）：登录 → 待完成 → 答题提交 → 回执卡片 → 结果与反馈 → 订正。
// 提交结果用页内回执卡片呈现，不再用 alert；反馈按题给判定 chip、原因与原答对照。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
let token = localStorage.getItem('hs_student_token') || '';
let assignmentPage=1,notifPage=1,notifEpoch=0;
let me = null,knownStudentId=null,authEpoch=0,detailEpoch=0,listEpoch=0,loginBusy=false;
const authSnapshot=()=>({epoch:authEpoch,token,studentId:knownStudentId});
const sameAuth=auth=>auth.epoch===authEpoch&&auth.token===token&&(!auth.studentId||auth.studentId===knownStudentId);
const sameDetail=route=>sameAuth(route.auth)&&detailEpoch===route.epoch;
function matchesDetail(route,data){
  if(!sameDetail(route)||data?.assignment?.id!==route.id||typeof data.studentId!=='string'||(knownStudentId&&knownStudentId!==data.studentId))return false;
  if(!knownStudentId)knownStudentId=data.studentId;
  return true;
}
const localDate=value=>value?new Date(value).toLocaleString('zh-CN',{hour12:false}):'';
// Persist only a request key, intended operation, and SHA-256 of the payload.
// Raw student answers stay in the current page or server, never in browser storage.
const pendingStoreKey=(student,assignment)=>'hs_pending_submission:'+student+':'+assignment;
function rememberedRequest(key){try{
  const record=JSON.parse(sessionStorage.getItem(key)||'null');
  if(!record)return null;
  if(!/^[-_A-Za-z0-9]{16,128}$/.test(record.requestKey||'')||!['initial','revision'].includes(record.kind)||!(/^[a-f0-9]{64}$/.test(record.hash||'')))return null;
  return record;
}catch{return null;}}
function rememberRequest(key,value){try{sessionStorage.setItem(key,JSON.stringify(value));return true;}catch{return false;}}
function forgetRequest(key){try{sessionStorage.removeItem(key);}catch{}}
async function payloadHash(payload){
  if(!globalThis.crypto?.subtle)return null;
  const normalized=JSON.stringify({kind:payload.kind,hintSeen:payload.hintSeen,answers:Object.entries(payload.answers).sort(([a],[b])=>a.localeCompare(b))});
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(normalized));
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
}

function toast(msg) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options = {}, auth=authSnapshot()) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}`, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok){const err=new Error(data.error||`请求失败 ${res.status}`);err.status=res.status;throw err;}
  return data;
}

function clearDetail(){
  ++detailEpoch;$('detailView').hidden=true;$('detailBody').innerHTML='';
}
function clearSession(){
  const old=token;++authEpoch;++listEpoch;++notifEpoch;clearDetail();
  token='';me=null;knownStudentId=null;assignmentPage=notifPage=1;notifCache=[];loginBusy=false;
  if(localStorage.getItem('hs_student_token')===old){localStorage.removeItem('hs_student_token');localStorage.removeItem('hs_student_name');}
  $('listView').innerHTML='';$('notifList').innerHTML='';
  $('notifBtn').textContent='通知';$('loginBtn').disabled=false;$('stuChangeBtn').disabled=false;
  for(const id of ['password','username','stuCurPass','stuNewPass','stuNewPass2'])$(id).value='';
  $('stuPwErr').textContent='';$('stuPwOk').textContent='';$('loginError').textContent='';
  const message=document.querySelector('.toast');if(message){clearTimeout(message._t);message.textContent='';message.classList.remove('show');}
  showLogin();
}
async function boot() {
  if (!token) return showLogin();
  const auth=authSnapshot(),epoch=++listEpoch;
  clearDetail();
  try {
    const { assignments } = await api('/api/student/assignments',{},auth);
    if(!sameAuth(auth)||epoch!==listEpoch)return;
    $('loginView').hidden = true;
    document.body.classList.add('hs-authenticated');
    $('pwView').hidden = false;
    const name = me?.displayName || me?.username || localStorage.getItem('hs_student_name') || '';
    $('who').textContent = name ? `${name} · 已登录` : '已登录';
    $('logoutBtn').hidden = false;
    $('notifBtn').hidden = false;
    renderList(assignments,auth);
    refreshNotifCount(auth);
  } catch(e) {
    if(!sameAuth(auth)||epoch!==listEpoch)return;
    if(e.status===401||e.status===403){clearSession();return;}
    if(!document.body.classList.contains('hs-authenticated')){clearSession();$('loginError').textContent='无法验证登录，请检查网络后重试。';return;}
    $('listView').hidden=false;$('listView').textContent='无法加载作业，请检查网络后刷新页面。';toast(e.message);
  }
}
function showLogin() {
  document.body.classList.remove('hs-authenticated');
  $('loginView').hidden = false;
  $('listView').hidden = true;
  $('detailView').hidden = true;
  $('pwView').hidden = true;
  $('notifView').hidden = true;
  $('logoutBtn').hidden = true;
  $('notifBtn').hidden = true;
  $('who').textContent = '';
}

// 站内通知（I-36）：未读数挂在顶栏入口上，点开看列表，可全部标已读。
let notifCache = [];
async function refreshNotifCount(auth=authSnapshot()) {
  try {
    if(!sameAuth(auth)||!auth.token)return null;
    const epoch=++notifEpoch,data=await api('/api/notifications',{},auth);
    if(!sameAuth(auth)||epoch!==notifEpoch)return null;
    notifCache=data.notifications;
    $('notifBtn').textContent = data.unreadCount ? `通知（${data.unreadCount}）` : '通知';
    return data;
  } catch { return null; }
}

function renderNotifs(auth=authSnapshot()) {
  if(!sameAuth(auth)||!auth.token)return;
  const box = $('notifList');
  box.innerHTML = notifCache.length ? '' : '<p class="muted">暂无通知。</p>';
  const view=hsPageSlice(notifCache,notifPage);notifPage=view.page;
  for (const n of view.rows) {
    const row = document.createElement('div');
    row.className = `notif-row${n.read ? ' read' : ''}`;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const grow = document.createElement('div');
    grow.style.flex = '1';
    const title = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = n.title;
    title.appendChild(strong);
    const body = document.createElement('div');
    body.className = 'muted';
    body.textContent = n.body || '';
    const time = document.createElement('div');
    time.className = 'muted';
    time.style.fontSize = '12px';
    time.textContent = localDate(n.createdAt);
    grow.append(title, body, time);
    row.append(dot, grow);
    if (!n.read) {
      row.title = '点击标为已读';
      row.onclick = async () => {
        if(!sameAuth(auth))return;
        try{await api('/api/notifications/read', { method: 'POST', body: JSON.stringify({ id: n.id }) },auth);
          if(sameAuth(auth)&&await refreshNotifCount(auth)&&sameAuth(auth))renderNotifs(auth);
        }catch(e){if(sameAuth(auth))toast(e.message);}
      };
    }
    box.appendChild(row);
  }
  if(view.total){const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','通知分页');box.appendChild(pager);hsRenderPager(pager,view,page=>{if(!sameAuth(auth))return;notifPage=page;renderNotifs(auth);});}
}

$('notifBtn').onclick = async () => {
  const auth=authSnapshot();
  if(!auth.token||!await refreshNotifCount(auth)||!sameAuth(auth))return;
  renderNotifs(auth);$('notifView').hidden=false;
};
$('notifCloseBtn').onclick = () => { ++notifEpoch;$('notifView').hidden = true; };
$('notifReadBtn').onclick = async () => {
  const auth=authSnapshot();if(!auth.token)return;
  try{await api('/api/notifications/read',{method:'POST',body:'{}'},auth);
    if(sameAuth(auth)&&await refreshNotifCount(auth)&&sameAuth(auth))renderNotifs(auth);
  }catch(e){if(sameAuth(auth))toast(e.message);}
};

$('stuChangeBtn').onclick = async () => {
  const auth=authSnapshot();if(!auth.token||$('stuChangeBtn').disabled)return;
  const err = $('stuPwErr');
  const ok = $('stuPwOk');
  err.textContent = '';
  ok.textContent = '';
  const cur = $('stuCurPass').value;
  const next = $('stuNewPass').value;
  const next2 = $('stuNewPass2').value;
  if (!cur || !next) { err.textContent = '请把当前密码和新密码都填上'; return; }
  if (next.length < 4) { err.textContent = '新密码至少 4 位'; return; }
  if (next !== next2) { err.textContent = '两次输入的新密码不一致'; return; }
  $('stuChangeBtn').disabled=true;
  try {
    await api('/api/student/me/password',{method:'POST',body:JSON.stringify({currentPassword:cur,newPassword:next})},auth);
    if(!sameAuth(auth))return;
    clearSession();$('loginError').textContent='密码已修改，请用新密码重新登录。';
  } catch(e){if(sameAuth(auth))err.textContent=e.message;}
  finally{if(sameAuth(auth))$('stuChangeBtn').disabled=false;}
};

$('loginBtn').onclick = async () => {
  if(loginBusy||token)return;
  ++authEpoch;const auth=authSnapshot();loginBusy=true;$('loginBtn').disabled=true;
  try {
    const data=await api('/api/login',{method:'POST',body:JSON.stringify({username:$('username').value,password:$('password').value})},auth);
    if(!sameAuth(auth))return;
    $('password').value='';
    if(data.user.role==='teacher'){localStorage.setItem('hs_teacher_token',data.token);location.href='/teacher.html';return;}
    if(data.user.role!=='student')throw new Error('不支持的账号类型');
    token=data.token;me=data.user;knownStudentId=me.id;assignmentPage=notifPage=1;
    localStorage.setItem('hs_student_token',token);localStorage.setItem('hs_student_name',me.displayName||me.username);
    $('loginError').textContent='';loginBusy=false;$('loginBtn').disabled=false;
    await boot();
  }catch(e){if(sameAuth(auth))$('loginError').textContent=e.message;}
  finally{if(sameAuth(auth)){loginBusy=false;$('loginBtn').disabled=false;}}
};
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });

$('logoutBtn').onclick = async () => {
  const auth=authSnapshot();if(!auth.token)return;
  clearSession();
  try{await api('/api/logout',{method:'POST'},auth);}catch{/* Local session already cleared. */}
};
function renderList(assignments,auth=authSnapshot()) {
  if(!sameAuth(auth)||!auth.token)return;
  clearDetail();
  const view = $('listView');
  view.hidden = false;
  $('detailView').hidden = true;
  view.innerHTML = assignments.length ? '' : '<div class="card muted">暂无分发给你的作业。老师发布后会出现在这里。</div>';
  const page=hsPageSlice(assignments,assignmentPage);assignmentPage=page.page;
  for (const a of page.rows) {
    const card = document.createElement('div');
    card.className = 'card item-row';
    const status = (a.expired||a.status==='closed') && !a.submitted
      ? (a.status==='closed'?'<span class="chip red">已关闭</span>':'<span class="chip red">已过期</span>')
      : a.submitted
        ? (a.revision_open ? '<span class="chip blue">已提交 · 订正开放中</span>' : '<span class="chip blue">已提交</span>')
        : '<span class="chip amber">待完成</span>';
    card.innerHTML = `<div><strong></strong><div class="muted">${esc(a.unit || '')}${a.dueAt?' · 截止 '+esc(localDate(a.dueAt)):''}</div></div>
      <span style="display:flex;gap:8px;align-items:center">${status}</span>`;
    card.querySelector('strong').textContent = a.title;
    const btn = document.createElement('button');
    btn.className = 'secondary small';
    btn.textContent = a.submitted||a.expired||a.status==='closed' ? '查看' : '去完成';
    btn.onclick = () => {if(sameAuth(auth))return openDetail(a.id,auth);};
    card.querySelector('span:last-child').appendChild(btn);
    view.appendChild(card);
  }
  const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','学生作业分页');view.appendChild(pager);hsRenderPager(pager,page,next=>{if(!sameAuth(auth))return;assignmentPage=next;renderList(assignments,auth);});
}

const VERDICT_TEXT = { correct: '达到要求', wrong: '未达到', partial: '部分达到', unjudgeable: '暂无法判断' };
const VERDICT_CHIP = { correct: 'blue', wrong: 'red', partial: 'amber', unjudgeable: 'red' };
const KIND_TEXT = { initial: '首次提交', revision: '订正' };

function feedbackCard(data) {
  const lastRound = data.rounds.at(-1);
  if (!lastRound) return null;
  const fb = document.createElement('div');
  fb.className = 'card';
  fb.style.marginTop = '12px';
  fb.innerHTML = '<h3 style="margin-top:0;font-size:16px">批改结果与反馈</h3>';
  const feedbackRows=document.createElement('div'),pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','批改反馈分页');fb.append(feedbackRows,pager);
  const renderFeedback=(pageNumber)=>{const page=hsPageSlice(lastRound.answers,pageNumber);feedbackRows.innerHTML='';
  for (const ans of page.rows) {
    const item = data.items.find((i) => i.id === ans.itemId);
    const row = document.createElement('div');
    row.className = 'fb-row';
    const grow = document.createElement('div');
    grow.className = 'grow';
    const head = document.createElement('div');
    head.innerHTML = `<strong>第 ${item.paperOrdinal??item.ordinal} 题</strong> <span class="muted">（${esc(item.difficulty)}）</span>`;
    grow.appendChild(head);
    const prompt = document.createElement('div');
    prompt.className = 'muted';
    prompt.textContent = item.prompt; prompt.style.whiteSpace = 'pre-wrap';
    grow.appendChild(prompt);
    if (ans.text) {
      const orig = document.createElement('div');
      orig.className = 'orig';
      orig.textContent = ans.text;
      grow.appendChild(orig);
    }
    if (ans.judgment) {
      const j = document.createElement('div');
      j.style.marginTop = '6px';
      j.innerHTML = `<span class="chip ${VERDICT_CHIP[ans.judgment.verdict] || ''}">${esc(VERDICT_TEXT[ans.judgment.verdict] ?? ans.judgment.verdict)}</span>`
        + (ans.judgment.source === 'teacher' ? ' <span class="chip plain">教师改判</span>' : '')
        + (ans.judgment.cause ? ` <span class="muted">${esc(ans.judgment.cause)}</span>` : '');
      grow.appendChild(j);
    } else {
      const p = document.createElement('div');
      p.className = 'muted';
      p.style.marginTop = '6px';
      p.textContent = ans.text?.trim()?'待教师批改':'本轮未作答';
      grow.appendChild(p);
    }
    row.appendChild(grow);
    feedbackRows.appendChild(row);
  }
  hsRenderPager(pager,page,renderFeedback);};renderFeedback(1);
  return fb;
}

async function openDetail(id,auth=authSnapshot()) {
  if(!sameAuth(auth)||!auth.token)return;
  const route={auth,id,epoch:++detailEpoch};++listEpoch;
  let data;
  try{data=await api(`/api/student/assignments/${encodeURIComponent(id)}`,{},auth);}
  catch(e){if(sameDetail(route)){if(e.status===401){clearSession();return;}toast('读取作业失败：'+e.message);}return;}
  if(!matchesDetail(route,data))return;
  const storageKey=pendingStoreKey(data.studentId,id);
  let remembered=rememberedRequest(storageKey),recovered=null;
  if(remembered?.requestKey){
    try{
      if(!sameDetail(route))return;
      const result=await api(`/api/student/assignments/${encodeURIComponent(id)}/receipt/${encodeURIComponent(remembered.requestKey)}`,{},auth);
      if(!sameDetail(route))return;
      recovered=result.receipt;forgetRequest(storageKey);remembered=null;
      data=await api(`/api/student/assignments/${encodeURIComponent(id)}`,{},auth);
      if(!matchesDetail(route,data))return;
    }catch(e){if(!sameDetail(route))return;if(e.status!==404)toast('上次回执尚未核实，请不要重复提交');}
  }
  if(!sameDetail(route))return;
  $('listView').hidden = true;
  $('detailView').hidden = false;
  const body = $('detailBody');
  body.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'card';
  head.innerHTML = `<h2 style="margin:0 0 4px;font-size:18px"></h2>
    <div class="muted">我的卷面：${esc(data.variantKey)} · ${data.items.length} 题${data.support?.hints ? ' · 本卷附提示支持' : ''}${data.assignment.dueAt ? ` · 截止 ${esc(localDate(data.assignment.dueAt))}` : ''}</div>
    ${data.assignment.status==='closed'?'<div style="margin-top:8px"><span class="chip red">已关闭，不再接受首次提交</span></div>':data.assignment.expired ? '<div style="margin-top:8px"><span class="chip red">已过截止时间，不再接受首次提交</span></div>' : ''}`;
  head.querySelector('h2').textContent = data.assignment.title;
  body.appendChild(head);
  if(recovered){const recoveredCard=document.createElement('div');recoveredCard.className='card';recoveredCard.textContent='已恢复上次提交回执：'+String(recovered.submissionId).slice(0,8)+' · '+localDate(recovered.receivedAt)+'，无需重复提交。';body.appendChild(recoveredCard);}
  if(remembered){const warning=document.createElement('div');warning.className='card';warning.textContent='上次提交回执仍未知。仅保存了提交编号和校验摘要，没有在浏览器保存原答；请用完全相同的内容重新提交，或刷新核对是否已经入库。';body.appendChild(warning);}
  const fb = feedbackCard(data);
  if (fb) body.appendChild(fb);

  if (data.rounds.length) {
    const hist = document.createElement('div');
    hist.className = 'card';
    hist.style.marginTop = '12px';
    hist.innerHTML = '<h3 style="margin-top:0;font-size:16px">提交记录</h3>';
    const rounds=document.createElement('div'),pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','提交记录分页');hist.append(rounds,pager);
    const renderRounds=(number)=>{const page=hsPageSlice(data.rounds,number);rounds.innerHTML='';
    for (const r of page.rows) {
      const p = document.createElement('p');
      p.style.margin = '4px 0';
      p.innerHTML = `<span class="chip plain">${esc(KIND_TEXT[r.kind] || r.kind)}</span> <span class="muted">${esc(localDate(r.receivedAt))}</span>`
        + (r.hintSeen ? ' <span class="chip amber plain">使用过提示（自报）</span>' : '');
      rounds.appendChild(p);
    }
    hsRenderPager(pager,page,renderRounds);};renderRounds(1);
    body.appendChild(hist);
  }

  const form = document.createElement('div');
  form.className = 'card';
  form.style.marginTop = '12px';
  const isRevision = data.rounds.some((r) => r.kind === 'initial');
  form.innerHTML = `<h3 style="margin-top:0;font-size:16px">${isRevision ? '订正' : '作答'}</h3>`;
  const lastRound = data.rounds.at(-1);
  const textareas = new Map();
  let hintOpened=false,request=null,metadataPersisted=!!remembered;
  for (const item of data.items) {
    const label = document.createElement('label');
    label.textContent = `第 ${item.paperOrdinal??item.ordinal} 题（${item.difficulty}）`;
    const p = document.createElement('div');
    p.textContent = item.prompt; p.style.whiteSpace = 'pre-wrap';
    const ta = document.createElement('textarea');
    ta.rows = 3;
    const prev = lastRound?.answers.find((a) => a.itemId === item.id);
    if (prev?.text) ta.value = prev.text;
    textareas.set(item.id, ta);
    form.append(label, p);
    if (item.hint) {
      const h=document.createElement('details');h.className='muted';h.style.margin='4px 0 6px';
      const summary=document.createElement('summary');summary.textContent='查看提示';h.appendChild(summary);
      const text=document.createElement('div');text.textContent=item.hint;h.appendChild(text);
      h.ontoggle=()=>{if(h.open){hintOpened=true;const checkbox=form.querySelector('#hintSeen');if(checkbox){checkbox.checked=true;checkbox.disabled=true;}}};
      form.append(h);
    }
    form.append(ta);
  }
  const hintLabel = document.createElement('label');
  hintLabel.innerHTML = '<input type="checkbox" id="hintSeen" style="width:auto"> 本次使用过提示（自报）';
  hintLabel.hidden=!data.items.some(i=>i.hint);
  const submitBtn = document.createElement('button');
  submitBtn.textContent = '提交';
  const canSubmit = isRevision ? data.assignment.revisionOpen : data.assignment.status==='published'&&!data.assignment.expired;
  if (!canSubmit) {
    submitBtn.disabled = true;
    for(const ta of textareas.values())ta.disabled=true;
    submitBtn.textContent = !isRevision?(data.assignment.status==='closed'?'作业已关闭':'已过截止时间'):'订正尚未开放';
  }
  const receiptBox = document.createElement('div');
  receiptBox.style.marginTop = '12px';
  submitBtn.onclick = async () => {
    if(!sameDetail(route)||!canSubmit||submitBtn.disabled)return;
    submitBtn.disabled=true;for(const ta of textareas.values())ta.disabled=true;
    submitBtn.textContent = '正在提交…';
    try {
      if(!request){
        const answers={};for(const [itemId,ta] of textareas)answers[itemId]=ta.value;
        const candidate={answers,kind:isRevision?'revision':'initial',hintSeen:hintOpened||(form.querySelector('#hintSeen')?.checked??false)};
        const hash=await payloadHash(candidate);
        if(!sameDetail(route))return;
        if(remembered&&(remembered.hash!==hash||remembered.kind!==candidate.kind||!hash)){
          receiptBox.textContent='无法核对上次提交：本次作答与上次不同。请恢复原内容或刷新查询回执；不会用旧编号提交不同内容。';
          for(const ta of textareas.values())ta.disabled=false;submitBtn.disabled=false;submitBtn.textContent='核实后重试';return;
        }
        const requestKey=remembered?.requestKey??globalThis.crypto?.randomUUID?.()??('request-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2));
        request={...candidate,requestKey};
        if(hash){
          remembered={requestKey,kind:candidate.kind,hash};
          metadataPersisted=rememberRequest(storageKey,remembered);
        }
      }
      if(!sameDetail(route))return;
      const {receipt}=await api(`/api/student/assignments/${encodeURIComponent(id)}/submit`,{method:'POST',body:JSON.stringify(request)},auth);
      if(!sameDetail(route))return;
      forgetRequest(storageKey);remembered=null;
      receiptBox.innerHTML = `<div class="card" style="background:var(--accent-soft);border-color:var(--accent)">
        <strong>已提交，回执已生成</strong>
        <div class="muted">回执 ${esc(String(receipt.submissionId).slice(0, 8))}… · ${esc(localDate(receipt.receivedAt))} · ${receipt.queuedCount} 道非空作答待批改（目前需教师批改）</div>
        <div style="margin-top:10px"><button class="secondary small" id="backToList">返回作业列表</button></div></div>`;
      receiptBox.querySelector('#backToList').onclick = () => {if(sameDetail(route))return boot();};
      toast('已提交');
      submitBtn.textContent = '已提交';
    } catch (e) {
      if(!sameDetail(route))return;
      const definite=e.status>=400&&e.status<500;
      if(definite){request=null;forgetRequest(storageKey);remembered=null;for(const ta of textareas.values())ta.disabled=false;}
      receiptBox.innerHTML = `<p class="error">${definite?'提交未通过':'提交结果未确认'}：${esc(e.message)}。内容已保留，${definite?'请检查记录后再提交':'重试将使用同一提交编号，不会重复提交'}。${!definite&&!metadataPersisted?'请不要刷新或关闭本页：当前浏览器未能保存回执查询编号。':''}</p>`;
      submitBtn.disabled = false;
      submitBtn.textContent = definite?'重新提交':'核实并重试本次提交';
    }
  };
  form.append(hintLabel, document.createElement('br'), submitBtn, receiptBox);
  body.appendChild(form);
}

$('backBtn').onclick = boot;
boot();
