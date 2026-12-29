// 账号页（I-17 新增）：当前教师身份、修改密码（改后全部会话失效，需重登）、退出登录。
const $ = (id) => document.getElementById(id);
let teacherPage=1;

async function boot() {
  const shell = await hsInitShell('account');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('wrap').hidden = false;
  const { user } = await hsApi('/api/teacher/me');
  $('infoCard').innerHTML = `
    <div style="display:flex;gap:14px;align-items:center">
      <div class="avatar" style="width:56px;height:56px;flex-basis:56px;font-size:24px">${hsEsc((user.displayName || user.username || '师').slice(0, 1))}</div>
      <div><div style="font-size:19px;font-weight:700">${hsEsc(user.displayName || user.username)}</div>
      <div class="muted">@${hsEsc(user.username)} · 教师</div></div>
    </div>
    <table class="tbl" style="margin-top:14px"><tbody>
      <tr><td style="width:110px"><strong>账号 ID</strong></td><td class="num">${hsEsc(user.id.slice(0, 8))}…</td></tr>
      <tr><td><strong>登录有效期</strong></td><td>7 天（到期或改密码后需重新登录）</td></tr>
      <tr><td><strong>权限</strong></td><td>仅可操作自己创建的班级与学生；看不到其他教师的班级</td></tr>
    </tbody></table>`;
  await loadTeachers();
}

async function loadTeachers() {
  const box = $('teacherList');
  if (!box) return;
  const { teachers } = await hsApi('/api/teacher/accounts');
  const renderTeachers=()=>{const view=hsPageSlice(teachers,teacherPage);teacherPage=view.page;
  box.innerHTML = teachers.length
    ? `<table class="tbl"><thead><tr><th>教师</th><th>用户名</th><th>创建于</th><th>操作</th></tr></thead><tbody>
      ${view.rows.map((t) => `<tr><td><strong>${hsEsc(t.display_name)}</strong></td><td>@${hsEsc(t.username)}</td><td class="muted">${hsEsc((t.created_at || '').slice(0, 10))}</td><td><button class="secondary small" data-treset="${t.id}" data-name="${hsEsc(t.display_name)}">重置密码</button></td></tr>`).join('')}
      </tbody></table><nav id="teacherPager" class="roster-pager" aria-label="教师账号分页" hidden></nav>`
    : '<p class="muted" style="margin:0">暂无教师账号</p>';
  box.querySelectorAll('[data-treset]').forEach((btn) => {
    btn.onclick = () => {
      const area = $('teacherResetArea');
      area.innerHTML = `<div class="field" style="margin-bottom:8px"><label>为 ${hsEsc(btn.dataset.name)} 设置新密码
        <input id="teacherNewPass" type="text" placeholder="新密码（至少 4 位）" autocomplete="off"></label></div>
        <div style="display:flex;gap:10px;align-items:center">
          <button class="danger-ghost small" id="confirmTeacherReset">确认重置（对方原会话将失效，需用新密码重登）</button>
          <button class="ghost small" id="cancelTeacherReset">取消</button>
          <span class="error" id="teacherResetErr"></span>
        </div>`;
      area.querySelector('#cancelTeacherReset').onclick = () => { area.innerHTML = ''; };
      area.querySelector('#confirmTeacherReset').onclick = async () => {
        const pw = area.querySelector('#teacherNewPass').value;
        if (pw.length < 4) { area.querySelector('#teacherResetErr').textContent = '新密码至少 4 位'; return; }
        try {
          await hsApi(`/api/teacher/accounts/${btn.dataset.treset}/reset-password`, {
            method: 'POST', body: JSON.stringify({ password: pw }),
          });
          area.innerHTML = '';
          hsToast('密码已重置');
        } catch (e) { area.querySelector('#teacherResetErr').textContent = e.message; }
      };
    };
  });
  hsRenderPager(box.querySelector('#teacherPager'),view,page=>{teacherPage=page;renderTeachers();});};renderTeachers();
}

$('createTeacherBtn').onclick = async () => {
  const err = $('createTeacherErr');
  const ok = $('createTeacherOk');
  err.textContent = '';
  ok.textContent = '';
  const username = $('newTeacherUsername').value.trim();
  const displayName = $('newTeacherName').value.trim();
  const password = $('newTeacherPass').value;
  if (!username || !displayName || !password) { err.textContent = '请把用户名、显示名和初始密码都填上'; return; }
  if (password.length < 4) { err.textContent = '初始密码至少 4 位'; return; }
  try {
    const { user } = await hsApi('/api/teacher/accounts', {
      method: 'POST', body: JSON.stringify({ username, displayName, password }),
    });
    ok.textContent = `已创建教师账号 ${user.displayName}（@${user.username}），对方可用初始密码登录。`;
    $('newTeacherUsername').value = '';
    $('newTeacherName').value = '';
    $('newTeacherPass').value = '';
    await loadTeachers();
  } catch (e) { err.textContent = e.message; }
};

$('changeBtn').onclick = async () => {
  const err = $('changeErr');
  const ok = $('changeOk');
  err.textContent = '';
  ok.textContent = '';
  const cur = $('curPass').value;
  const next = $('newPass').value;
  const next2 = $('newPass2').value;
  if (!cur || !next) { err.textContent = '请把当前密码和新密码都填上'; return; }
  if (next.length < 4) { err.textContent = '新密码至少 4 位'; return; }
  if (next !== next2) { err.textContent = '两次输入的新密码不一致'; return; }
  try {
    await hsApi('/api/teacher/me/password', {
      method: 'POST', body: JSON.stringify({ currentPassword: cur, newPassword: next }),
    });
    ok.textContent = '密码已修改，正在退出，请用新密码重新登录。';
    setTimeout(() => {
      localStorage.removeItem('hs_teacher_token');
      location.href = '/teacher.html';
    }, 1200);
  } catch (e) { err.textContent = e.message; }
};

$('logoutBtn2').onclick = async () => {
  try { await hsApi('/api/logout', { method: 'POST' }); } catch { /* 忽略 */ }
  localStorage.removeItem('hs_teacher_token');
  location.href = '/teacher.html';
};

boot();
