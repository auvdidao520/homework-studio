// 教师端共享壳（I-17）：侧栏导航、登录门、toast。
// 各教师页只需放 <aside class="sidebar" id="sidebar"></aside> 并调用 hsInitShell(当前页)。
const hsToken = () => localStorage.getItem('hs_teacher_token') || '';
const hsFormatDate = (value) => value ? new Date(value).toLocaleString('zh-CN',{hour12:false}) : '';
const hsEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

async function hsApi(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${hsToken()}`,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
  return data;
}

function hsToast(msg) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}

const HS_NAV = [
  { block: '工作台', items: [
    { key: 'chat', href: '/teacher.html', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16v10H9l-5 4v-14Z"/><path d="M8 9h8M8 12h5"/></svg>', label: '会话' },
    { key: 'compose', href: '/compose.html', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h10l4 4v12H5z"/><path d="M15 4v5h4M8 13h8M8 16h5"/></svg>', label: '出题' },
    { key: 'dashboard', href: '/dashboard.html', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 16v-5M12 16V8M16 16v-3"/></svg>', label: '检查批改看板' },
    { key: 'assignments', href: '/assignments.html', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="16" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>', label: '作业' },
    { key: 'notifications', href: '/notifications.html', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 17h14l-2-3v-3a5 5 0 0 0-10 0v3zM10 20h4"/></svg>', label: '通知' },
  ] },
  { block: '管理', items: [
    { key: 'classes', href: '/classes.html', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3"/><path d="M3 18c0-3 2-5 6-5s6 2 6 5M16 5a3 3 0 0 1 0 6M18 13c2 1 3 3 3 5"/></svg>', label: '班级管理' },  ] },
];

function hsSidebarHtml(active, extraHtml = '') {
  const blocks = HS_NAV.map((b) => `
    <div class="nav-block"><h3>${b.block}</h3>
      ${b.items.map((i) => `<button class="nav-item ${i.key === active ? 'active' : ''}" data-href="${i.href}" ${i.key === active ? 'aria-current="page"' : ''}><span class="ic">${i.icon}</span>${i.label}</button>`).join('')}
    </div>`).join('');
  return `
    <div class="brand"><div class="logo" aria-hidden="true">
      <svg width="26" height="26" viewBox="0 0 26 26" fill="none" focusable="false">
        <path d="m3 10 9.2-5a1.7 1.7 0 0 1 1.6 0l9.2 5-9.2 5a1.7 1.7 0 0 1-1.6 0Z" fill="currentColor"/>
        <path d="m4.2 14.1 8 4.4a1.7 1.7 0 0 0 1.6 0l8-4.4M4.2 17.8l8 4.4a1.7 1.7 0 0 0 1.6 0l8-4.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
        <path d="m9 9.9 4.5-2.45" stroke="#0071e3" stroke-width="1.2" stroke-linecap="round"/>
      </svg>
    </div><div><div class="name">Homework Studio</div></div><button class="icon-btn hs-mobile-close" id="hsMobileClose" aria-label="收起侧栏" title="收起侧栏">×</button></div>
    ${blocks}
    ${extraHtml}
    <div class="bottom">
      <div class="user-card" id="hsUserCard" title="账号">
        <div class="avatar" id="hsAvatar">师</div>
        <div class="grow"><div class="nm" id="hsUserName">教师</div></div>
        <button class="ghost small" id="hsLogout">退出</button>
      </div>
    </div>
    <div class="sb-resizer" id="hsResizer" title="拖动改宽 · 双击折叠"></div>`;
}

// 未登录时在页面主体渲染登录卡（不再让用户面对一行红字死胡同）。
function hsRenderLogin(mount, onDone) {
  mount.innerHTML = `
    <div class="login-wrap">
      <div class="login-card">
        <div class="brand-c"><div class="logo" aria-hidden="true"><svg width="38" height="38" viewBox="0 0 26 26" fill="none" focusable="false">
        <path d="m3 10 9.2-5a1.7 1.7 0 0 1 1.6 0l9.2 5-9.2 5a1.7 1.7 0 0 1-1.6 0Z" fill="currentColor"/>
        <path d="m4.2 14.1 8 4.4a1.7 1.7 0 0 0 1.6 0l8-4.4M4.2 17.8l8 4.4a1.7 1.7 0 0 0 1.6 0l8-4.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
        <path d="m9 9.9 4.5-2.45" stroke="#0071e3" stroke-width="1.2" stroke-linecap="round"/>
      </svg></div><h1>Homework Studio</h1></div>
        <div class="card">
          <nav class="login-role-switch" aria-label="选择登录端"><a href="/teacher.html" aria-current="page">教师端</a><a href="/student.html">学生端</a></nav>
          <div class="field"><label>用户名<input id="hsLoginUser" autocomplete="username"></label></div>
          <div class="field"><label>密码<input id="hsLoginPass" type="password" autocomplete="current-password"></label></div>
          <p class="error" id="hsLoginErr"></p>
          <button id="hsLoginBtn" style="width:100%">登录</button>
        </div>
      </div>
    </div>`;
  document.getElementById('hsLoginBtn').onclick = async () => {
    try {
      const res = await fetch('/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('hsLoginUser').value,
          password: document.getElementById('hsLoginPass').value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '登录失败');
      if (data.user.role === 'student') {
        localStorage.setItem('hs_student_token', data.token);
        localStorage.setItem('hs_student_name', data.user.displayName || data.user.username);
        location.href = '/student.html';
        return;
      }
      if (data.user.role !== 'teacher') throw new Error('不支持的账号类型');
      localStorage.setItem('hs_teacher_token', data.token);
      onDone();
    } catch (e) { document.getElementById('hsLoginErr').textContent = e.message; }
  };
}

async function hsInitShell(active, { extraHtml = '' } = {}) {
  document.body.classList.remove('hs-authenticated');
  // 恢复拖动改过的左栏宽度（I-20）。
  const savedW = parseInt(localStorage.getItem('hs_sidebar_width') || '', 10);
  if (savedW >= 200 && savedW <= 420) document.documentElement.style.setProperty('--sidebar-w', `${savedW}px`);
  // 窄屏默认收起左栏（抽屉式，不遮正文）；桌面默认展开；显式存过的状态优先。
  const stored = localStorage.getItem('hs_sidebar_collapsed');
  if (stored === '1' || (stored === null && window.innerWidth <= 760)) document.body.classList.add('sidebar-collapsed');
  const sb = document.getElementById('sidebar');
  if (sb) {
    sb.innerHTML = hsSidebarHtml(active, extraHtml);
    document.getElementById('hsMobileClose').onclick=()=>{document.body.classList.add('sidebar-collapsed');localStorage.setItem('hs_sidebar_collapsed','1');};
    let switching = false;
    sb.querySelectorAll('[data-href]').forEach((b) => { b.onclick = () => {
      if(switching)return;
      const current=sb.querySelector('.nav-item.active');
      if(!current||current===b||!b.animate||window.matchMedia?.('(prefers-reduced-motion: reduce)').matches){location.href=b.dataset.href;return;}
      switching=true;
      const host=sb.getBoundingClientRect(),a=current.getBoundingClientRect(),target=b.getBoundingClientRect();
      const pill=document.createElement('span');pill.className='nav-motion-pill';pill.setAttribute('aria-hidden','true');
      Object.assign(pill.style,{top:(a.top-host.top+sb.scrollTop)+'px',left:(a.left-host.left)+'px',width:a.width+'px',height:a.height+'px'});
      sb.appendChild(pill);sb.classList.add('nav-transitioning');
      pill.animate([{transform:'translateY(0)'},{transform:'translateY('+(target.top-a.top)+'px)'}],{duration:145,easing:'cubic-bezier(.2,.8,.25,1)',fill:'forwards'});
      setTimeout(()=>{location.href=b.dataset.href;},145);
    }; });
    document.getElementById('hsLogout').onclick = async () => {
      try { await hsApi('/api/logout', { method: 'POST' }); } catch { /* 忽略 */ }
      localStorage.removeItem('hs_teacher_token');
      location.href = '/teacher.html';
    };
    // 账号入口收敛到用户卡：整卡点击进账号页（退出按钮除外）。
    const card = document.getElementById('hsUserCard');
    if (card) card.onclick = (e) => { if (e.target.id !== 'hsLogout') location.href = '/account.html'; };
    // 左栏可拖动改宽（200–420px，存 localStorage）＋双击手柄折叠（I-20）。
    const rz = document.getElementById('hsResizer');
    if (rz) {
      rz.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        document.body.classList.add('sb-dragging');
        const startX = e.clientX;
        const startW = sb.getBoundingClientRect().width;
        const move = (ev) => {
          const nw = Math.min(420, Math.max(200, startW + ev.clientX - startX));
          document.documentElement.style.setProperty('--sidebar-w', `${nw}px`);
        };
        const up = () => {
          document.body.classList.remove('sb-dragging');
          localStorage.setItem('hs_sidebar_width', String(Math.round(sb.getBoundingClientRect().width)));
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });
      rz.addEventListener('dblclick', () => {
        const c = document.body.classList.toggle('sidebar-collapsed');
        localStorage.setItem('hs_sidebar_collapsed', c ? '1' : '0');
      });
    }
  }
  const toggle = document.getElementById('toggleSidebar');
  if (toggle) {
    toggle.onclick = () => {
      const collapsed = document.body.classList.toggle('sidebar-collapsed');
      localStorage.setItem('hs_sidebar_collapsed', collapsed ? '1' : '0');
    };
  }
  if (!hsToken()) return { loggedIn: false, classes: [] };
  try {
    const [{ user }, { classes }] = await Promise.all([hsApi('/api/teacher/me'), hsApi('/api/teacher/classes')]);
    const nameEl = document.getElementById('hsUserName');
    if (nameEl) nameEl.textContent = user.displayName || user.username;
    const av = document.getElementById('hsAvatar');
    if (av) av.textContent = (user.displayName || user.username || '师').slice(0, 1);
    // 通知未读数（I-36）：挂到左栏「通知」入口上；取不到不挡壳。
    try {
      const { unreadCount } = await hsApi('/api/notifications');
      if (unreadCount > 0) {
        const navBtn = sb?.querySelector('[data-href="/notifications.html"]');
        if (navBtn) {
          const badge = document.createElement('span');
          badge.className = 'notif-badge';
          badge.textContent = String(unreadCount);
          navBtn.appendChild(badge);
        }
      }
    } catch { /* 通知数取不到不挡壳 */ }
    document.body.classList.add('hs-authenticated');
    return { loggedIn: true, user, classes, classId: classes.length===1?classes[0].id:'' };
  } catch {
    return { loggedIn: false, classes: [] };
  }
}

// Business scope belongs to the page that uses it, not the global navigation.
// Single class needs no picker; multi-class writes require an explicit choice
// (or a specific authorized record link supplied by that page).
function hsMountClassScope(root,classes,{preferredId='',onChange=()=>{}}={}){
  const valid=id=>classes.some(c=>c.id===id);
  let current=classes.length===1?classes[0].id:valid(preferredId)?preferredId:'';
  root.innerHTML='';root.hidden=classes.length===1;
  if(classes.length===0){root.textContent='请先创建班级。';return '';}
  if(classes.length===1)return current;
  const label=document.createElement('label');label.textContent='班级';
  const select=document.createElement('select');select.setAttribute('id','taskClassSelect');
  select.setAttribute('aria-label','本页任务班级');
  select.innerHTML='<option value="">请选择班级</option>'+classes.map(c=>`<option value="${hsEsc(c.id)}">${hsEsc(c.name)}</option>`).join('');
  select.value=current;label.appendChild(select);root.appendChild(label);
  select.onchange=()=>{
    const next=valid(select.value)?select.value:'';
    if(next===current)return;
    if(onChange(next)===false){select.value=current;return;}
    current=next;
  };
  return current;
}

// Shared local pagination: never modifies server data or other view state.
function hsPageSlice(rows,page,pageSize=10){
  const total=rows.length,pages=Math.max(1,Math.ceil(total/pageSize)),current=Math.max(1,Math.min(pages,Number(page)||1)),start=(current-1)*pageSize;
  return {rows:rows.slice(start,start+pageSize),total,pages,page:current,start:total?start+1:0,end:Math.min(total,start+pageSize)};
}
const hsPagerState=new WeakMap();
function hsRenderPager(root,view,onChange){
  if(!root)return;const {page,pages,total,start,end}=view;
  const wasFocused=!!root.contains?.(document.activeElement);
  root.hidden=!total;root.innerHTML='<span class="page-meta" role="status">共 '+total+' 条 · '+start+'–'+end+' · 第 '+page+'/'+pages+' 页</span><div class="page-buttons"></div>';
  hsPagerState.set(root,{view,onChange});
  const buttons=root.querySelector('.page-buttons');
  const width=root.clientWidth||640,capacity=Math.max(3,Math.min(10,Math.floor((width-176)/44)));
  const first=Math.max(1,Math.min(pages-capacity+1,page-Math.floor(capacity/2))),last=Math.min(pages,first+capacity-1);
  const add=(text,target,disabled=false,current=false,kind='number')=>{const b=document.createElement('button');b.type='button';b.className='page-btn page-'+kind;b.textContent=text;b.disabled=disabled;b.setAttribute('data-page',String(target));b.setAttribute('aria-label',kind==='number'?'第 '+text+' 页':text);if(current)b.setAttribute('aria-current','page');b.onclick=()=>{if(target!==page&&!disabled)onChange(target)};buttons.appendChild(b);};
  const ellipsis=()=>{const e=document.createElement('span');e.textContent='…';e.className='page-ellipsis';e.setAttribute('aria-hidden','true');buttons.appendChild(e);};
  add('上一页',page-1,page===1,false,'previous');if(first>1)ellipsis();
  for(let p=first;p<=last;p++)add(String(p),p,false,p===page);
  if(last<pages)ellipsis();add('下一页',page+1,page===pages,false,'next');
  if(wasFocused)root.querySelector('[aria-current="page"]')?.focus?.({preventScroll:true});
}
window.addEventListener?.('resize',()=>{for(const root of document.querySelectorAll('.roster-pager')){const saved=hsPagerState.get(root);if(saved&&!root.hidden)hsRenderPager(root,saved.view,saved.onChange)}});
