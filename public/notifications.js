// 通知页（I-36）：站内通知列表＋未读数＋标已读。数据走 /api/notifications，
// 服务端按登录教师本人收口，本页不做任何过滤口径。
const $ = (id) => document.getElementById(id);
let notifPage=1,loadEpoch=0;

const TYPE_TEXT = {
  assignment_published: '作业发布',
  submission_received: '新的提交',
  judgment_done: '批改完成',
  revision_open: '订正开放',
  judgment_corrected: '教师改判',
};

function render(data) {
  const {notifications,unreadCount}=data;const view=hsPageSlice(notifications,notifPage);notifPage=view.page;
  const root = $('notifRoot');
  root.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'card';
  head.style.marginBottom = '12px';
  head.innerHTML = `<span>${unreadCount ? `有 <strong>${unreadCount}</strong> 条未读` : '没有未读通知'}</span>`;
  const readBtn = document.createElement('button');
  readBtn.className = 'secondary small';
  readBtn.textContent = '全部标已读';
  readBtn.disabled = unreadCount === 0;
  readBtn.style.marginLeft = '10px';
  readBtn.onclick = async () => {
    await hsApi('/api/notifications/read', { method: 'POST', body: '{}' });
    load();
  };
  head.appendChild(readBtn);
  root.appendChild(head);

  if (!notifications.length) {
    const empty = document.createElement('div');
    empty.className = 'card muted';
    empty.textContent = '暂无通知。学生提交作业后会出现在这里。';
    root.appendChild(empty);
    return;
  }
  const card = document.createElement('div');
  card.className = 'card';
  for (const n of view.rows) {
    const row = document.createElement('div');
    row.className = `notif-row${n.read ? ' read' : ''}`;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const grow = document.createElement('div');
    grow.style.flex = '1';
    grow.style.minWidth = '0';
    const title = document.createElement('div');
    title.innerHTML = `<span class="chip plain">${TYPE_TEXT[n.type] ?? '通知'}</span> <strong></strong>`;
    title.querySelector('strong').textContent = n.title;
    const body = document.createElement('div');
    body.className = 'muted';
    body.textContent = n.body || '';
    const time = document.createElement('div');
    time.className = 'muted';
    time.style.fontSize = '12px';
    time.textContent = (n.createdAt || '').slice(0, 19).replace('T', ' ');
    grow.append(title, body, time);
    row.append(dot, grow);
    if (!n.read) {
      row.title = '点击标为已读';
      row.onclick = async () => {
        await hsApi('/api/notifications/read', { method: 'POST', body: JSON.stringify({ id: n.id }) });
        load();
      };
    }
    card.appendChild(row);
  }
  root.appendChild(card);
  const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','通知分页');root.appendChild(pager);
  hsRenderPager(pager,view,page=>{notifPage=page;render(data);});
}

async function load() {
  const epoch=++loadEpoch,data=await hsApi('/api/notifications');
  if(epoch===loadEpoch)render(data);
}

async function boot() {
  const shell = await hsInitShell('notifications', {});
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('wrap').hidden = false;
  await load();
}

boot();
