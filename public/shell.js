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


// Progressive enhancement for single-choice selects. Native nodes remain the source of truth.
(function hsEnhanceSelects(){
  if(typeof MutationObserver!=='function'||!document.documentElement||typeof HTMLSelectElement==='undefined')return;
  const states=new WeakMap(),live=new Set(),patchedOptions=new WeakSet();
  let current=null,sequence=0;
  const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
  const eligible=s=>s instanceof HTMLSelectElement&&!s.multiple&&s.size<=1&&!s.hasAttribute('data-native-select');
  const disabled=s=>s.matches(':disabled');
  const labelText=s=>{
    const explicit=s.getAttribute('aria-label');if(explicit)return explicit;
    const ids=(s.getAttribute('aria-labelledby')||'').trim().split(/\s+/).filter(Boolean);
    if(ids.length){const name=ids.map(id=>document.getElementById(id)?.textContent?.trim()||'').join(' ').trim();if(name)return name;}
    const labels=[...(s.labels||[])].map(l=>{const copy=l.cloneNode(true);copy.querySelectorAll('select,.hs-select,input,button').forEach(n=>n.remove());return copy.textContent.trim();}).filter(Boolean);
    return labels.join(' ')||({'itemType':'题型','difficulty':'难度','goalId':'学习目标'}[s.dataset.f||s.dataset.draftField]||'选择选项');
  };
  function bindNativeProperty(node,prop,prototype,after){
    const d=Object.getOwnPropertyDescriptor(prototype,prop);if(!d?.get||!d?.set||Object.prototype.hasOwnProperty.call(node,prop))return false;
    try{Object.defineProperty(node,prop,{configurable:true,enumerable:d.enumerable,get(){return d.get.call(this);},set(v){d.set.call(this,v);after(this);}});return true;}catch{return false;}
  }
  function bindOptions(s){
    for(const o of s.options){if(patchedOptions.has(o))continue;patchedOptions.add(o);
      bindNativeProperty(o,'selected',HTMLOptionElement.prototype,option=>{const owner=option.closest('select'),st=states.get(owner);if(st)sync(st);});
    }
  }
  function sync(st,refresh=true){
    const s=st.select;if(states.get(s)!==st)return;if(!eligible(s)){teardown(st);return;}
    bindOptions(s);
    const o=s.options[s.selectedIndex],caption=o?.label||o?.textContent||'请选择';
    st.caption.textContent=caption;st.trigger.title=caption;
    st.trigger.setAttribute('aria-label',labelText(s)+'：'+caption);
    st.trigger.setAttribute('aria-required',String(s.required));
    st.trigger.setAttribute('aria-disabled',String(disabled(s)));
    st.trigger.tabIndex=disabled(s)?-1:st.tabIndex;
    st.wrapper.hidden=s.hidden||s.style.display==='none';
    st.wrapper.classList.toggle('hs-select-disabled',disabled(s));
    if(s.validity.valid){st.trigger.removeAttribute('aria-invalid');st.trigger.removeAttribute('aria-describedby');st.error.hidden=true;st.error.textContent='';}
    if(current===st&&refresh){if(disabled(s)||st.wrapper.hidden)close(st,false);else renderOptions(st);}
  }
  function optionDisabled(o){return o.disabled||o.parentElement?.tagName==='OPTGROUP'&&o.parentElement.disabled;}
  function setActive(st,index,scroll=true){
    if(!st.list)return;
    st.active=index;
    for(const row of st.list.querySelectorAll('[data-hs-index]'))row.toggleAttribute('data-active',Number(row.dataset.hsIndex)===index);
    const row=st.list.querySelector('[data-hs-index="'+index+'"]');
    if(row){st.trigger.setAttribute('aria-activedescendant',row.id);st.search?.setAttribute('aria-activedescendant',row.id);if(scroll){const a=row.getBoundingClientRect(),b=st.list.getBoundingClientRect();if(a.top<b.top)st.list.scrollTop-=b.top-a.top;else if(a.bottom>b.bottom)st.list.scrollTop+=a.bottom-b.bottom;}}
    else{st.trigger.removeAttribute('aria-activedescendant');st.search?.removeAttribute('aria-activedescendant');}
  }
  function renderOptions(st){
    const s=st.select,list=st.list;if(!list)return;
    const query=(st.search?.value||'').trim().toLocaleLowerCase();list.replaceChildren();st.visible=[];
    let lastGroup=null;
    for(let i=0;i<s.options.length;i++){
      const o=s.options[i],name=o.label||o.textContent||'',group=o.parentElement?.tagName==='OPTGROUP'?o.parentElement:null;
      if(query&&!name.toLocaleLowerCase().includes(query)&&!String(o.value).toLocaleLowerCase().includes(query))continue;
      if(group&&group!==lastGroup){const head=el('div','hs-option-group',group.label);head.setAttribute('role','presentation');list.append(head);}
      lastGroup=group;
      const row=el('div','hs-option',name);row.id=st.id+'-option-'+i;row.dataset.hsIndex=String(i);row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(s.selectedIndex===i));row.setAttribute('aria-disabled',String(!!optionDisabled(o)));
      if(!optionDisabled(o)){st.visible.push(i);row.addEventListener('pointermove',()=>setActive(st,i,false));row.addEventListener('click',()=>choose(st,i));}
      row.addEventListener('pointerdown',e=>{if(e.pointerType==='mouse')e.preventDefault();});
      list.append(row);
    }
    if(!list.children.length){const empty=el('div','hs-option-empty','没有匹配的选项');empty.setAttribute('role','status');list.append(empty);}
    setActive(st,st.visible.includes(st.active)?st.active:st.visible.includes(s.selectedIndex)?s.selectedIndex:st.visible[0]??-1,false);
    position(st);
  }
  function position(st){
    if(current!==st||!st.popup||!st.trigger.isConnected)return;
    const r=st.trigger.getBoundingClientRect(),vw=document.documentElement.clientWidth,vh=window.innerHeight;
    if(disabled(st.select)||st.trigger.closest('[hidden],[inert]')||r.width===0||r.height===0||r.bottom<0||r.top>vh){close(st,false);return;}
    const width=Math.min(vw-24,Math.max(r.width,Math.min(240,vw-24))),desired=Math.min(332,st.popup.scrollHeight||332);
    const below=vh-r.bottom-12,above=r.top-12,up=below<Math.min(desired,170)&&above>below;
    const maxHeight=Math.max(80,Math.min(332,up?above:below)),left=Math.min(vw-width-12,Math.max(12,r.left));
    const host=st.popupHost,hostRect=host===document.body?null:host.getBoundingClientRect();
    st.popup.style.width=width+'px';st.popup.style.maxHeight=maxHeight+'px';st.popup.style.left=(left-(hostRect?.left||0))+'px';
    st.popup.style.top=(up?Math.max(8,r.top-8-Math.min(maxHeight,st.popup.scrollHeight)):r.bottom+7)-(hostRect?.top||0)+'px';
    st.popup.dataset.side=up?'up':'down';
  }
  function open(st,focusSearch=false){
    if(disabled(st.select)||st.wrapper.hidden)return;
    if(current===st){close(st,true);return;}
    if(current)close(current,false);
    current=st;sync(st,false);
    const popup=el('div','hs-select-popup');popup.setAttribute('data-hs-popup','');
    const host=st.select.closest('dialog[open]')||document.body;st.popupHost=host;
    if(host!==document.body)popup.style.position='absolute';
    st.popup=popup;
    if(st.select.options.length>8){const search=el('input','hs-select-search');search.type='search';search.placeholder='搜索选项';search.setAttribute('aria-label','搜索选项');search.setAttribute('aria-controls',st.id);
      search.addEventListener('input',()=>{st.active=-1;renderOptions(st);});search.addEventListener('keydown',e=>key(st,e,true));popup.append(search);st.search=search;
    }
    st.list=el('div','hs-select-options');st.list.id=st.id;st.list.setAttribute('role','listbox');st.list.setAttribute('aria-label',labelText(st.select));popup.append(st.list);
    host.append(popup);st.trigger.setAttribute('aria-controls',st.id);st.trigger.setAttribute('aria-expanded','true');st.active=st.select.selectedIndex;
    renderOptions(st);if(current!==st)return;
    st.anchorObserver=new MutationObserver(()=>position(st));for(let n=st.wrapper.parentElement;n;n=n.parentElement)st.anchorObserver.observe(n,{attributes:true,attributeFilter:['hidden','style','class','inert','disabled']});
    setActive(st,st.active);if(st.search&&focusSearch)st.search.focus({preventScroll:true});
  }
  function close(st,restore){
    if(current!==st)return;
    current=null;st.anchorObserver?.disconnect();st.anchorObserver=null;st.trigger.setAttribute('aria-expanded','false');st.trigger.removeAttribute('aria-controls');st.trigger.removeAttribute('aria-activedescendant');
    st.popup?.remove();st.popup=st.list=st.search=null;
    if(restore&&st.trigger.isConnected&&!disabled(st.select))st.trigger.focus({preventScroll:true});
  }
  function choose(st,index){
    const opt=st.select.options[index];if(!opt||optionDisabled(opt)||disabled(st.select))return;
    const before=st.select.selectedIndex;close(st,true);st.select.selectedIndex=index;
    if(before!==index){st.select.dispatchEvent(new Event('input',{bubbles:true}));st.select.dispatchEvent(new Event('change',{bubbles:true}));}
    sync(st);
  }
  function focusNext(trigger,back){
    const modal=trigger.closest('dialog[open]'),root=modal||document;
    const nodes=[...root.querySelectorAll('a[href],button,input,textarea,select,summary,[contenteditable="true"],[tabindex]')].filter(n=>n.tabIndex>=0&&!n.matches(':disabled')&&!n.closest('[inert],[hidden]')&&n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden');
    // Native tab traversal puts positive tabindex before regular document-order controls.
    nodes.sort((a,b)=>(a.tabIndex>0?a.tabIndex:Infinity)-(b.tabIndex>0?b.tabIndex:Infinity));
    const index=nodes.indexOf(trigger),next=nodes[index+(back?-1:1)]||(modal?nodes[back?nodes.length-1:0]:null);
    if(next&&next!==trigger){next.focus();return true;}return false;
  }
  function key(st,e,inSearch=false){
    if(disabled(st.select))return;
    const k=e.key,opened=current===st;
    if(k==='Tab'){if(opened){close(st,inSearch);if(inSearch&&focusNext(st.trigger,e.shiftKey))e.preventDefault();}return;}
    if(k==='Escape'){if(opened){e.preventDefault();e.stopPropagation();close(st,true);}return;}
    if(k==='Enter'||k===' '&&!inSearch){
      e.preventDefault();if(!opened)open(st,true);else if(st.active>=0)choose(st,st.active);return;
    }
    if(['ArrowDown','ArrowUp','Home','End'].includes(k)){
      if(inSearch&&(k==='Home'||k==='End'))return;
      e.preventDefault();if(!opened)open(st,false);
      const a=st.visible||[];if(!a.length)return;const i=a.indexOf(st.active);
      const next=k==='Home'?a[0]:k==='End'?a.at(-1):k==='ArrowDown'?a[Math.min(a.length-1,i+1)]:a[Math.max(0,i<0?a.length-1:i-1)];
      setActive(st,next);return;
    }
    if(!inSearch&&opened&&k.length===1&&!e.ctrlKey&&!e.metaKey&&!e.altKey){const c=k.toLocaleLowerCase(),found=(st.visible||[]).find(i=>String(st.select.options[i]?.label||'').toLocaleLowerCase().startsWith(c));if(found!==undefined){e.preventDefault();setActive(st,found);}}
  }
  function teardown(st,detached=false){
    if(states.get(st.select)!==st)return;
    if(current===st)close(st,false);st.observer?.disconnect();st.abort.abort();states.delete(st.select);live.delete(st);
    const s=st.select;if(st.boundValue)delete s.value;if(st.boundIndex)delete s.selectedIndex;s.classList.remove('hs-select-native');
    if(st.ariaHidden===null)s.removeAttribute('aria-hidden');else s.setAttribute('aria-hidden',st.ariaHidden);
    if(st.oldTab===null)s.removeAttribute('tabindex');else s.setAttribute('tabindex',st.oldTab);
    if(st.wrapper.isConnected&&!detached){st.wrapper.before(s);st.wrapper.remove();}else if(st.wrapper.contains(s)){if(st.wrapper.parentNode)st.wrapper.before(s);else s.remove();st.wrapper.remove();}else st.wrapper.remove();
  }
  function mount(s){
    if(!eligible(s)||states.has(s)||!s.parentNode)return;
    const wrapper=el('span','hs-select'),trigger=el('span','hs-select-trigger'),caption=el('span','hs-select-caption'),arrow=el('span','hs-select-chevron'),error=el('span','hs-select-error');
    const id='hs-options-'+(++sequence),oldTab=s.getAttribute('tabindex'),ariaHidden=s.getAttribute('aria-hidden');
    if(s.style.width)wrapper.style.width=s.style.width;
    if(s.style.minWidth)wrapper.style.minWidth=s.style.minWidth;
    if(s.style.maxWidth)wrapper.style.maxWidth=s.style.maxWidth;
    trigger.setAttribute('role','combobox');trigger.setAttribute('aria-haspopup','listbox');trigger.setAttribute('aria-expanded','false');trigger.setAttribute('aria-autocomplete','none');arrow.setAttribute('aria-hidden','true');trigger.append(caption,arrow);
    error.id=id+'-error';error.setAttribute('role','alert');error.hidden=true;
    const st={select:s,wrapper,trigger,caption,error,id,oldTab,ariaHidden,tabIndex:s.tabIndex,observer:null,active:-1,abort:new AbortController()};
    states.set(s,st);live.add(st);
    s.before(wrapper);wrapper.append(s,trigger,error);s.classList.add('hs-select-native');s.setAttribute('aria-hidden','true');s.tabIndex=-1;
    st.boundValue=bindNativeProperty(s,'value',HTMLSelectElement.prototype,()=>sync(st));st.boundIndex=bindNativeProperty(s,'selectedIndex',HTMLSelectElement.prototype,()=>sync(st));
    trigger.addEventListener('click',e=>{e.preventDefault();trigger.focus({preventScroll:true});open(st,true);});trigger.addEventListener('keydown',e=>key(st,e));
    s.addEventListener('input',()=>sync(st),{signal:st.abort.signal});s.addEventListener('change',()=>sync(st),{signal:st.abort.signal});
    s.addEventListener('focus',()=>{if(states.get(s)===st)trigger.focus({preventScroll:true});},{signal:st.abort.signal});
    s.addEventListener('invalid',e=>{if(states.get(s)!==st)return;e.preventDefault();trigger.setAttribute('aria-invalid','true');trigger.setAttribute('aria-describedby',error.id);error.textContent=s.validationMessage;error.hidden=false;trigger.focus();},{signal:st.abort.signal});
    st.observer=new MutationObserver(()=>sync(st));st.observer.observe(s,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['disabled','selected','label','value','multiple','size','required','hidden','aria-label','aria-labelledby','style','data-native-select']});
    sync(st,false);
  }
  function scan(node){if(node.nodeType!==1)return;if(node instanceof HTMLSelectElement)mount(node);node.querySelectorAll?.('select').forEach(mount);}
  document.querySelectorAll('select').forEach(mount);
  const observer=new MutationObserver(records=>{
    for(const r of records){if(r.type==='childList'){r.addedNodes.forEach(scan);}else if(r.target.tagName==='FIELDSET'){r.target.querySelectorAll('select').forEach(s=>{const st=states.get(s);if(st)sync(st);});}else if(r.target instanceof HTMLSelectElement&&!states.has(r.target))mount(r.target);}
    for(const st of live)if(!st.select.isConnected)teardown(st,true);
  });
  observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','multiple','size','data-native-select']});
  document.addEventListener('pointerdown',e=>{const st=current;if(st&&!st.wrapper.contains(e.target)&&!st.popup?.contains(e.target))close(st,false);},true);
  document.addEventListener('focusin',e=>{const st=current;if(st&&!st.wrapper.contains(e.target)&&!st.popup?.contains(e.target))close(st,false);});
  document.addEventListener('reset',e=>setTimeout(()=>{for(const st of live)if(st.select.form===e.target)sync(st);},0),true);
  window.addEventListener('resize',()=>{if(current)position(current);});window.addEventListener('scroll',e=>{if(current&&(!(e.target instanceof Node)||!current.popup?.contains(e.target)))position(current);},true);
})();
