// 班级管理页（I-17 新增）：班级列表 + 详情（名单 / 批量导入 / 重置密码）。
// 列表—详情布局：桌面并排，窄屏先列表、点进详情、返回仍在原处。
const $ = (id) => document.getElementById(id);
let classes = [];
let selectedId = null,detailEpoch=0,classPage=1,studentPage=1;
let lastStudentClass=null;

async function boot() {
  const shell = await hsInitShell('classes');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('wrap').hidden = false;
  await loadClasses();
}

async function loadClasses() {
  const data = await hsApi('/api/teacher/classes');
  classes = data.classes || [];
  if (!classes.some((c) => c.id === selectedId)) selectedId = classes.length===1?classes[0].id:null;
  if(selectedId){const index=classes.findIndex(c=>c.id===selectedId);if(index>=0)classPage=Math.floor(index/10)+1;}
  renderList();
  if (selectedId) openDetail(selectedId);
}

function renderList() {
  const list = $('classList');
  list.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = `<h3 style="font-size:16px">新建班级</h3>
    <div class="field"><label>班级名称<input id="newClassName" placeholder="例如：高一（3）班" maxlength="40"></label></div>
    <button id="createClassBtn" style="width:100%">创建班级</button>
    <p class="error" id="createErr"></p>`;
  card.querySelector('#createClassBtn').onclick = async () => {
    const name = card.querySelector('#newClassName').value.trim();
    if (!name) { card.querySelector('#createErr').textContent = '请先填班级名称'; return; }
    try {
      const { class: created } = await hsApi('/api/teacher/classes', { method: 'POST', body: JSON.stringify({ name }) });
      hsToast('班级已创建');
      await loadClasses();
      selectedId = created.id;
      const index=classes.findIndex(c=>c.id===selectedId);classPage=Math.floor(Math.max(0,index)/10)+1;
      renderList();
      openDetail(selectedId);
    } catch (e) { card.querySelector('#createErr').textContent = e.message; }
  };
  list.appendChild(card);

  if (!classes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = '<div class="big">还没有班级</div>先在上面新建一个班级，再导入学生。';
    list.appendChild(empty);
    return;
  }
  const rows=document.createElement('div');rows.className='stack';list.appendChild(rows);const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','班级列表分页');list.appendChild(pager);
  const renderClassRows=()=>{rows.innerHTML='';const view=hsPageSlice(classes,classPage);classPage=view.page;
  for (const c of view.rows) {
    const row = document.createElement('div');
    row.className = 'row-item';
    if (c.id === selectedId) row.style.borderColor = 'var(--accent)';
    row.innerHTML = `<div class="avatar">班</div><div class="grow"><div class="title"></div>
      <div class="muted">创建于 ${(c.created_at || '').slice(0, 10)}</div></div>
      `;
    row.querySelector('.title').textContent = c.name;
    row.onclick = () => {
      selectedId = c.id;
      renderClassRows();
      openDetail(c.id);
    };
    rows.appendChild(row);
  }
  hsRenderPager(pager,view,next=>{classPage=next;renderClassRows();});};renderClassRows();
}

async function openDetail(classId) {
  if(lastStudentClass!==classId){studentPage=1;lastStudentClass=classId;}
  const epoch=++detailEpoch;
  const cls = classes.find((c) => c.id === classId);
  const box = $('detail');
  if (!cls) return;
  box.innerHTML = '<div class="card"><span class="muted">加载中…</span></div>';
  try {
    const { students } = await hsApi(`/api/teacher/classes/${classId}/students`);
    if(epoch!==detailEpoch||selectedId!==classId)return;
    const studentRow=s=>`<tr><td><strong>${hsEsc(s.display_name)}</strong><div class="faint">@${hsEsc(s.username)}</div></td>
      <td><button class="secondary small" data-reset="${s.id}" data-name="${hsEsc(s.display_name)}">重置密码</button></td></tr>`;
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px">
        <div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap">
          <h2 style="font-size:20px">${hsEsc(cls.name)}</h2>
          <span class="chip blue plain">${students.length} 名学生</span>
          <span style="flex:1"></span>
        </div>
        
      </div>
      <div class="card" style="margin-bottom:14px">
        <h3 style="font-size:16px">学生名单</h3>
        ${students.length ? `<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>学生</th><th>操作</th></tr></thead><tbody id="studentRows"></tbody></table></div><nav id="studentPager" class="roster-pager" aria-label="学生名单分页" hidden></nav>`
          : '<div class="empty"><div class="big">这个班还没有学生</div>用下面的批量导入一次加进来。</div>'}
        <div id="resetArea" style="margin-top:12px"></div>
      </div>
      <div class="card">
        <h3 style="font-size:16px">批量导入学生</h3>
        <p class="muted" style="margin-top:0">每行一位学生：<code>姓名 用户名 密码</code>（空格分隔）</p>
        <div class="field"><label>学生清单<textarea id="importText" rows="5" placeholder="张三 zhangsan 123456&#10;李四 lisi 123456"></textarea></label></div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <button id="importBtn">导入</button>
          <span class="muted" id="importMsg"></span>
        </div>
      </div>`;
    const renderStudentRows=()=>{if(!students.length)return;const view=hsPageSlice(students,studentPage);studentPage=view.page;box.querySelector('#studentRows').innerHTML=view.rows.map(studentRow).join('');
    box.querySelectorAll('[data-reset]').forEach((btn) => {
      btn.onclick = () => {
        const area = box.querySelector('#resetArea');
        area.innerHTML = `<div class="field" style="margin-bottom:8px"><label>为 ${hsEsc(btn.dataset.name)} 设置新密码
          <input id="newPass" type="text" placeholder="新密码（至少 4 位）" autocomplete="off"></label></div>
          <div style="display:flex;gap:10px;align-items:center">
            <button class="danger-ghost small" id="confirmReset">确认重置（该生原会话将失效，需用新密码重登）</button>
            <button class="ghost small" id="cancelReset">取消</button>
            <span class="error" id="resetErr"></span>
          </div>`;
        area.querySelector('#cancelReset').onclick = () => { area.innerHTML = ''; };
        area.querySelector('#confirmReset').onclick = async () => {
          const pw = area.querySelector('#newPass').value;
          if (pw.length < 4) { area.querySelector('#resetErr').textContent = '新密码至少 4 位'; return; }
          try {
            await hsApi(`/api/teacher/students/${btn.dataset.reset}/reset-password`, {
              method: 'POST', body: JSON.stringify({ password: pw }),
            });
            area.innerHTML = '';
            hsToast('密码已重置');
          } catch (e) { area.querySelector('#resetErr').textContent = e.message; }
        };
      };
    });
    hsRenderPager(box.querySelector('#studentPager'),view,page=>{studentPage=page;renderStudentRows();});};renderStudentRows();
    box.querySelector('#importBtn').onclick = async () => {
      const msg = box.querySelector('#importMsg');
      const lines = box.querySelector('#importText').value.split('\n').map((l) => l.trim()).filter(Boolean);
      const parsed = [];
      const bad = [];
      lines.forEach((line, i) => {
        const [displayName, username, password] = line.split(/\s+/);
        if (!displayName || !username || !password) bad.push(i + 1);
        else parsed.push({ displayName, username, password });
      });
      if (bad.length) { msg.textContent = `第 ${bad.join('、')} 行格式不对（需要：姓名 用户名 密码），未导入`; return; }
      if (!parsed.length) { msg.textContent = '请先粘贴学生清单'; return; }
      msg.textContent = '导入中…';
      try {
        const { created } = await hsApi(`/api/teacher/classes/${classId}/students/import`, {
          method: 'POST', body: JSON.stringify({ students: parsed }),
        });
        if(epoch===detailEpoch&&selectedId===classId)box.querySelector('#importText').value = '';
        hsToast(`已导入 ${created.length} 名学生`);
        if(epoch===detailEpoch&&selectedId===classId)openDetail(classId);
      } catch (e) { msg.textContent = `导入失败：${e.message}`; }
    };
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (e) {
    if(epoch!==detailEpoch||selectedId!==classId)return;
    box.innerHTML = `<div class="card"><span class="error">${hsEsc(e.message)}</span></div>`;
  }
}

boot();
