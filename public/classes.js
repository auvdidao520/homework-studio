// 班级管理页（I-17 新增）：班级列表 + 详情（名单 / 批量导入 / 重置密码）。
// 班级与学生工作区分离，选择状态与学生分页跨分区保留。
const $ = (id) => document.getElementById(id);
let classes = [];
let selectedId = null,detailEpoch=0,classPage=1,studentPage=1;
let lastStudentClass=null,studentLoadState='idle',createBusy=false,importBusy=false,importClassId=null;
let resetAttempt=null,resetInFlight=null;

async function boot() {
  const shell = await hsInitShell('classes');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('wrap').hidden = false;
  initClassDialogs();await loadClasses();
}

function switchClassTab(tab,focus=false){
  for(const [key,on] of [['Class',tab==='class'],['Student',tab==='student']]){const button=$('classTab'+key),panel=$('classPanel'+key);button.setAttribute('aria-selected',String(on));button.tabIndex=on?0:-1;panel.hidden=!on;if(on&&focus)button.focus();}
  if(tab==='student'&&selectedId)ensureDetail(selectedId);
}
function chooseClass(id,go=true){
  if(!classes.some(c=>c.id===id))return;
  selectedId=id;$('studentClassSelect').value=id;$('importOpen').disabled=false;renderList();
  if(go)switchClassTab('student',true);
  ensureDetail(id);
}
async function loadClasses(){
  const data=await hsApi('/api/teacher/classes');classes=data.classes||[];
  if(!classes.some(c=>c.id===selectedId))selectedId=classes.length===1?classes[0].id:null;
  if(selectedId){const i=classes.findIndex(c=>c.id===selectedId);classPage=Math.floor(i/10)+1;}
  $('classTotal').textContent=classes.length+' 个班级';$('studentClassSelect').innerHTML='<option value="">请选择班级</option>'+classes.map(c=>'<option value="'+hsEsc(c.id)+'">'+hsEsc(c.name)+'</option>').join('');
  $('studentClassSelect').value=selectedId||'';$('importOpen').disabled=!selectedId;renderList();
  if(selectedId)openDetail(selectedId);else{lastStudentClass=null;studentLoadState='idle';resetAttempt=null;++detailEpoch;$('studentTotal').textContent='';$('detail').innerHTML='<div class="empty"><div class="big">选择班级查看学生</div></div>';}
}
function renderList(){
  const list=$('classList');list.innerHTML='';
  if(!classes.length){list.innerHTML='<div class="empty"><div class="big">还没有班级</div>点击新建班级开始管理。</div>';return;}
  const rows=document.createElement('div');rows.className='class-rows';list.appendChild(rows);
  const pager=document.createElement('nav');pager.className='roster-pager';pager.setAttribute('aria-label','班级列表分页');list.appendChild(pager);
  const renderClassRows=()=>{const view=hsPageSlice(classes,classPage);classPage=view.page;rows.innerHTML='';
    for(const c of view.rows){const row=document.createElement('button');row.type='button';row.className='row-item class-row';row.setAttribute('aria-current',String(c.id===selectedId));row.innerHTML='<span class="avatar">班</span><span class="grow"><span class="title"></span><span class="muted" style="display:block">创建于 '+hsEsc((c.created_at||'').slice(0,10))+'</span></span><span class="class-go">查看学生 →</span>';row.querySelector('.title').textContent=c.name;row.onclick=()=>chooseClass(c.id);rows.appendChild(row);}
    hsRenderPager(pager,view,next=>{classPage=next;renderClassRows();});pager.hidden=view.pages<=1;
  };renderClassRows();
}
function initClassDialogs(){
  const cd=$('createClassDialog'),imp=$('importDialog');
  const closeCreate=()=>{if(createBusy)return;cd.close();$('newClassName').value='';$('createErr').textContent='';$('createClassOpen').focus({preventScroll:true});};
  const closeImport=()=>{if(importBusy)return;imp.close();$('importText').value='';$('importMsg').textContent='';importClassId=null;$('importOpen').focus({preventScroll:true});};
  $('createClassOpen').onclick=()=>{cd.showModal();$('newClassName').focus();};
  $('createClassClose').onclick=$('createClassCancel').onclick=closeCreate;
  cd.addEventListener('cancel',e=>{e.preventDefault();closeCreate();});
  $('importOpen').onclick=()=>{if(!selectedId)return;importClassId=selectedId;$('importClassInfo').textContent='导入到：'+(classes.find(c=>c.id===importClassId)?.name||'');imp.showModal();$('importText').focus();};
  $('importClose').onclick=$('importCancel').onclick=closeImport;
  imp.addEventListener('cancel',e=>{e.preventDefault();closeImport();});
  $('createClassBtn').onclick=async()=>{
    if(createBusy)return;const name=$('newClassName').value.trim();if(!name){$('createErr').textContent='请先填班级名称';return;}
    createBusy=true;$('createClassBtn').disabled=true;
    try{const {class:created}=await hsApi('/api/teacher/classes',{method:'POST',body:JSON.stringify({name})});hsToast('班级已创建');await loadClasses();selectedId=created.id;classPage=Math.floor(Math.max(0,classes.findIndex(c=>c.id===created.id))/10)+1;createBusy=false;closeCreate();chooseClass(created.id);}
    catch(e){$('createErr').textContent=e.message;}finally{createBusy=false;$('createClassBtn').disabled=false;}
  };
  $('importBtn').onclick=async()=>{
    if(importBusy||!importClassId||importClassId!==selectedId)return;const target=importClassId,msg=$('importMsg');
    const lines=$('importText').value.split('\n').map(l=>l.trim()).filter(Boolean),parsed=[],bad=[];
    lines.forEach((line,i)=>{const [displayName,username,password]=line.split(/\s+/);if(!displayName||!username||!password)bad.push(i+1);else parsed.push({displayName,username,password});});
    if(bad.length){msg.textContent='第 '+bad.join('、')+' 行格式不对（需要：姓名 用户名 密码），未导入';return;}
    if(!parsed.length){msg.textContent='请先粘贴学生清单';return;}
    importBusy=true;$('importBtn').disabled=true;msg.textContent='导入中…';
    try{const {created}=await hsApi('/api/teacher/classes/'+encodeURIComponent(target)+'/students/import',{method:'POST',body:JSON.stringify({students:parsed})});hsToast('已导入 '+created.length+' 名学生');importBusy=false;closeImport();if(selectedId===target)await openDetail(target);}
    catch(e){msg.textContent='导入失败：'+e.message;}finally{importBusy=false;$('importBtn').disabled=false;}
  };
  $('studentClassSelect').onchange=()=>{const id=$('studentClassSelect').value;if(id)chooseClass(id,false);else{selectedId=null;lastStudentClass=null;studentLoadState='idle';resetAttempt=null;++detailEpoch;$('importOpen').disabled=true;$('studentTotal').textContent='';$('detail').innerHTML='<div class="empty"><div class="big">选择班级查看学生</div></div>';renderList();}};
  for(const [key,tab] of [['Class','class'],['Student','student']]){const button=$('classTab'+key);button.onclick=()=>switchClassTab(tab);button.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();switchClassTab(e.key==='Home'?'class':e.key==='End'?'student':tab==='class'?'student':'class',true);}};}
}
function ensureDetail(classId){if(lastStudentClass!==classId||studentLoadState==='idle'||studentLoadState==='error')void openDetail(classId);}
function syncResetButtons(){for(const btn of $('detail').querySelectorAll('[data-reset]'))btn.disabled=!!resetInFlight;}
async function openDetail(classId) {
  if(lastStudentClass!==classId){studentPage=1;lastStudentClass=classId;}
  studentLoadState='loading';resetAttempt=null;
  const epoch=++detailEpoch;
  const cls = classes.find((c) => c.id === classId);
  const box = $('detail');
  if (!cls) return;
  $('studentTotal').textContent='';box.innerHTML = '<div class="card"><span class="muted">加载中…</span></div>';
  try {
    const { students } = await hsApi(`/api/teacher/classes/${classId}/students`);
    if(epoch!==detailEpoch||selectedId!==classId)return;
    studentLoadState='ready';
    const studentRow=s=>`<tr><td><strong>${hsEsc(s.display_name)}</strong><div class="faint">@${hsEsc(s.username)}</div></td>
      <td><button class="secondary small" data-reset="${s.id}" data-name="${hsEsc(s.display_name)}">重置密码</button></td></tr>`;
    $('studentTotal').textContent=students.length+' 名学生';
    box.innerHTML=`<div class="card"><h3 style="font-size:16px">学生名单</h3>
      ${students.length?`<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>学生</th><th>操作</th></tr></thead><tbody id="studentRows"></tbody></table></div><nav id="studentPager" class="roster-pager" aria-label="学生名单分页" hidden></nav>`:'<div class="empty"><div class="big">这个班还没有学生</div>使用上方批量导入添加学生。</div>'}
      <div id="resetArea" style="margin-top:12px"></div></div>`;
    const renderStudentRows=()=>{if(!students.length)return;const view=hsPageSlice(students,studentPage);studentPage=view.page;box.querySelector('#studentRows').innerHTML=view.rows.map(studentRow).join('');
    box.querySelectorAll('[data-reset]').forEach((btn) => {
      btn.onclick = () => {
        if(resetInFlight||epoch!==detailEpoch||selectedId!==classId)return;
        const area = box.querySelector('#resetArea');
        const attempt={classId,epoch,studentId:btn.dataset.reset,area};resetAttempt=attempt;
        const isCurrent=()=>resetAttempt===attempt&&selectedId===classId&&detailEpoch===epoch&&box.querySelector('#resetArea')===area;
        area.innerHTML = `<div class="field" style="margin-bottom:8px"><label>为 ${hsEsc(btn.dataset.name)} 设置新密码
          <input id="newPass" type="password" placeholder="新密码（至少 4 位）" autocomplete="new-password"></label></div>
          <div style="display:flex;gap:10px;align-items:center">
            <button class="danger-ghost small" id="confirmReset">确认重置（该生原会话将失效，需用新密码重登）</button>
            <button class="ghost small" id="cancelReset">取消</button>
            <span class="error" id="resetErr"></span>
          </div>`;
        const pwField=area.querySelector('#newPass'),cancel=area.querySelector('#cancelReset'),confirm=area.querySelector('#confirmReset'),err=area.querySelector('#resetErr');
        cancel.onclick=()=>{if(!isCurrent()||resetInFlight)return;resetAttempt=null;area.innerHTML='';btn.focus?.();};
        confirm.onclick=async()=>{
          if(!isCurrent()||resetInFlight)return;
          const pw=pwField.value;
          if(pw.length<4){err.textContent='新密码至少 4 位';return;}
          resetInFlight=attempt;confirm.disabled=cancel.disabled=pwField.disabled=true;err.textContent='正在重置…';syncResetButtons();
          try {
            await hsApi(`/api/teacher/students/${encodeURIComponent(attempt.studentId)}/reset-password`,{method:'POST',body:JSON.stringify({password:pw})});
            if(isCurrent()){resetAttempt=null;area.innerHTML='';}
            hsToast('密码已重置');
          } catch(e) {
            if(isCurrent())err.textContent=e.message;
            else hsToast('密码重置失败：'+e.message);
          } finally{
            if(resetInFlight===attempt)resetInFlight=null;
            if(isCurrent()){confirm.disabled=cancel.disabled=pwField.disabled=false;}
            syncResetButtons();
          }
        };
        pwField.focus?.();

      };
    });
    syncResetButtons();hsRenderPager(box.querySelector('#studentPager'),view,page=>{studentPage=page;renderStudentRows();});box.querySelector('#studentPager').hidden=view.pages<=1;};renderStudentRows();
  } catch (e) {
    if(epoch!==detailEpoch||selectedId!==classId)return;
    studentLoadState='error';
    box.innerHTML = `<div class="card"><span class="error">${hsEsc(e.message)}</span> <button id="retryStudentList" type="button" class="secondary small">重新读取名单</button></div>`;
    box.querySelector('#retryStudentList').onclick=()=>{if(selectedId===classId)ensureDetail(classId);};
  }
}

boot();
