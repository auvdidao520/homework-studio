// 学生端（I-12 + I-17 改版）：登录 → 待完成 → 答题提交 → 回执卡片 → 结果与反馈 → 订正。
// 提交结果用页内回执卡片呈现，不再用 alert；反馈按题给判定 chip、原因与原答对照。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
let token = localStorage.getItem('hs_student_token') || '';
let me = null;
const localDate=value=>value?new Date(value).toLocaleString('zh-CN',{hour12:false}):'';

function toast(msg) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok){const err=new Error(data.error||`请求失败 ${res.status}`);err.status=res.status;throw err;}
  return data;
}

async function boot() {
  if (!token) return showLogin();
  try {
    const { assignments } = await api('/api/student/assignments');
    $('loginView').hidden = true;
    $('pwView').hidden = false;
    const name = me?.displayName || me?.username || localStorage.getItem('hs_student_name') || '';
    $('who').textContent = name ? `${name} · 已登录` : '已登录';
    $('logoutBtn').hidden = false;
    $('notifBtn').hidden = false;
    renderList(assignments);
    refreshNotifCount();
  } catch(e) {if(e.status===401||e.status===403){showLogin();return;}$('listView').hidden=false;$('listView').textContent='无法加载作业，请检查网络后刷新页面。';toast(e.message);}
}

function showLogin() {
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
async function refreshNotifCount() {
  try {
    const data = await api('/api/notifications');
    notifCache = data.notifications;
    $('notifBtn').textContent = data.unreadCount ? `通知（${data.unreadCount}）` : '通知';
    return data;
  } catch { return null; }
}

function renderNotifs() {
  const box = $('notifList');
  box.innerHTML = notifCache.length ? '' : '<p class="muted">暂无通知。</p>';
  for (const n of notifCache) {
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
        await api('/api/notifications/read', { method: 'POST', body: JSON.stringify({ id: n.id }) });
        await refreshNotifCount();
        renderNotifs();
      };
    }
    box.appendChild(row);
  }
}

$('notifBtn').onclick = async () => {
  await refreshNotifCount();
  renderNotifs();
  $('notifView').hidden = false;
};
$('notifCloseBtn').onclick = () => { $('notifView').hidden = true; };
$('notifReadBtn').onclick = async () => {
  await api('/api/notifications/read', { method: 'POST', body: '{}' });
  await refreshNotifCount();
  renderNotifs();
};

$('stuChangeBtn').onclick = async () => {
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
  try {
    await api('/api/student/me/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: cur, newPassword: next }),
    });
    ok.textContent = '密码已修改，正在退出，请用新密码重新登录。';
    setTimeout(() => {
      localStorage.removeItem('hs_student_token');
      localStorage.removeItem('hs_student_name');
      token = '';
      me = null;
      showLogin();
    }, 1200);
  } catch (e) { err.textContent = e.message; }
};

$('loginBtn').onclick = async () => {
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('username').value, password: $('password').value }),
    });
    if (data.user.role !== 'student') throw new Error('请使用学生账号');
    token = data.token; me = data.user;
    localStorage.setItem('hs_student_token', token);
    localStorage.setItem('hs_student_name', data.user.displayName || data.user.username);
    $('loginError').textContent = '';
    boot();
  } catch (e) { $('loginError').textContent = e.message; }
};
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });

$('logoutBtn').onclick = async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* 忽略 */ }
  localStorage.removeItem('hs_student_token');
  localStorage.removeItem('hs_student_name');
  token = '';
  me = null;
  showLogin();
};

function renderList(assignments) {
  const view = $('listView');
  view.hidden = false;
  $('detailView').hidden = true;
  view.innerHTML = assignments.length ? '' : '<div class="card muted">暂无分发给你的作业。老师发布后会出现在这里。</div>';
  for (const a of assignments) {
    const card = document.createElement('div');
    card.className = 'card item-row';
    const status = a.expired && !a.submitted
      ? '<span class="chip red">已过期</span>'
      : a.submitted
        ? (a.revision_open ? '<span class="chip blue">已提交 · 订正开放中</span>' : '<span class="chip blue">已提交</span>')
        : '<span class="chip amber">待完成</span>';
    card.innerHTML = `<div><strong></strong><div class="muted">${esc(a.unit || '')}${a.dueAt?' · 截止 '+esc(localDate(a.dueAt)):''}</div></div>
      <span style="display:flex;gap:8px;align-items:center">${status}</span>`;
    card.querySelector('strong').textContent = a.title;
    const btn = document.createElement('button');
    btn.className = 'secondary small';
    btn.textContent = a.submitted ? '查看' : '去完成';
    btn.onclick = () => openDetail(a.id);
    card.querySelector('span:last-child').appendChild(btn);
    view.appendChild(card);
  }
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
  for (const ans of lastRound.answers) {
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
    prompt.textContent = item.prompt;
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
    fb.appendChild(row);
  }
  return fb;
}

async function openDetail(id) {
  const data = await api(`/api/student/assignments/${id}`);
  $('listView').hidden = true;
  $('detailView').hidden = false;
  const body = $('detailBody');
  body.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'card';
  head.innerHTML = `<h2 style="margin:0 0 4px;font-size:18px"></h2>
    <div class="muted">我的卷面：${esc(data.variantKey)} · ${data.items.length} 题${data.support?.hints ? ' · 本卷附提示支持' : ''}${data.assignment.dueAt ? ` · 截止 ${esc(localDate(data.assignment.dueAt))}` : ''}</div>
    ${data.assignment.expired ? '<div style="margin-top:8px"><span class="chip red">已过截止时间，不再接受首次提交</span></div>' : ''}`;
  head.querySelector('h2').textContent = data.assignment.title;
  body.appendChild(head);

  const fb = feedbackCard(data);
  if (fb) body.appendChild(fb);

  if (data.rounds.length) {
    const hist = document.createElement('div');
    hist.className = 'card';
    hist.style.marginTop = '12px';
    hist.innerHTML = '<h3 style="margin-top:0;font-size:16px">提交记录</h3>';
    for (const r of data.rounds) {
      const p = document.createElement('p');
      p.style.margin = '4px 0';
      p.innerHTML = `<span class="chip plain">${esc(KIND_TEXT[r.kind] || r.kind)}</span> <span class="muted">${esc(localDate(r.receivedAt))}</span>`
        + (r.hintSeen ? ' <span class="chip amber plain">使用过提示</span>' : '');
      hist.appendChild(p);
    }
    body.appendChild(hist);
  }

  const form = document.createElement('div');
  form.className = 'card';
  form.style.marginTop = '12px';
  const isRevision = data.rounds.some((r) => r.kind === 'initial');
  form.innerHTML = `<h3 style="margin-top:0;font-size:16px">${isRevision ? '订正' : '作答'}</h3>`;
  const lastRound = data.rounds.at(-1);
  const textareas = new Map();
  let hintOpened=false,request=null;
  for (const item of data.items) {
    const label = document.createElement('label');
    label.textContent = `第 ${item.paperOrdinal??item.ordinal} 题（${item.difficulty}）`;
    const p = document.createElement('div');
    p.textContent = item.prompt;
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
  hintLabel.innerHTML = '<input type="checkbox" id="hintSeen" style="width:auto"> 本次使用过提示';
  hintLabel.hidden=!data.items.some(i=>i.hint);
  const submitBtn = document.createElement('button');
  submitBtn.textContent = '提交';
  const canSubmit = (!isRevision || data.assignment.revisionOpen) && !(data.assignment.expired && !isRevision);
  if (!canSubmit) {
    submitBtn.disabled = true;
    for(const ta of textareas.values())ta.disabled=true;
    submitBtn.textContent = data.assignment.expired && !isRevision ? '已过截止时间' : '订正尚未开放';
  }
  const receiptBox = document.createElement('div');
  receiptBox.style.marginTop = '12px';
  submitBtn.onclick = async () => {
    if(submitBtn.disabled)return;
    if(!request){
      const answers={};for(const [itemId,ta] of textareas)answers[itemId]=ta.value;
      const requestKey=globalThis.crypto?.randomUUID?.()??('request-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2));
      request={answers,kind:isRevision?'revision':'initial',hintSeen:hintOpened||(form.querySelector('#hintSeen')?.checked??false),requestKey};
    }
    submitBtn.disabled=true;for(const ta of textareas.values())ta.disabled=true;
    submitBtn.textContent = '正在提交…';
    try {
      const { receipt } = await api(`/api/student/assignments/${id}/submit`, {
        method: 'POST',
        body: JSON.stringify(request),
      });
      receiptBox.innerHTML = `<div class="card" style="background:var(--accent-soft);border-color:var(--accent)">
        <strong>已提交，回执已生成</strong>
        <div class="muted">回执 ${esc(String(receipt.submissionId).slice(0, 8))}… · ${esc(localDate(receipt.receivedAt))} · ${receipt.queuedCount} 道非空作答待批改（目前需教师批改）</div>
        <div style="margin-top:10px"><button class="secondary small" id="backToList">返回作业列表</button></div></div>`;
      receiptBox.querySelector('#backToList').onclick = async () => {
        const { assignments } = await api('/api/student/assignments');
        renderList(assignments);
      };
      toast('已提交');
      submitBtn.textContent = '已提交';
    } catch (e) {
      const definite=e.status>=400&&e.status<500;
      if(definite){request=null;for(const ta of textareas.values())ta.disabled=false;}
      receiptBox.innerHTML = `<p class="error">${definite?'提交未通过':'提交结果未确认'}：${esc(e.message)}。内容已保留，${definite?'请检查记录后再提交':'重试将使用同一提交编号，不会重复提交'}。</p>`;
      submitBtn.disabled = false;
      submitBtn.textContent = definite?'重新提交':'核实并重试本次提交';
    }
  };
  form.append(hintLabel, document.createElement('br'), submitBtn, receiptBox);
  body.appendChild(form);
}

$('backBtn').onclick = boot;
boot();
