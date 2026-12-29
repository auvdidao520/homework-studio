// 出题页（I-25）：/build 的图形入口——题库选题＋手编题目 → 存草稿 → 改分类 → 发布。
// 全部经服务端接口复用既有工具动作（save_draft / revise_classification / publish），本页不自创规则。
const TYPES = ['计算', '解答', '证明', '填空', '选择'];
const DIFFS = ['基础', '中等', '困难'];
const $ = (id) => document.getElementById(id);
let classId = '';
let items = [];
let goals = [];
let quotas = null, quotaEditor = null;
let editingDraft = null;
let draftRows=[],draftGoals=[],draftDirty=false,savingContent=false,aiRevisionEnabled=false;
let draftScopeIssue='',criteriaLocked=false,goalContextEpoch=0;
let draftListEpoch=0,savingNewDraft=false,draftListPage=1,draftListClass=null;
let detailEpoch=0, selectionEpoch=0, previewState=null, publishing=false, previewing=false;

const sel = (options, value) => options.map((o) =>
  `<option value="${hsEsc(o)}" ${o === value ? 'selected' : ''}>${hsEsc(o)}</option>`).join('');

function goalOptionsHtml(options,current){
  const missing=current&&!options.some(g=>g.id===current);
  return '<option value="">不挂目标</option>'+(missing?'<option disabled selected value="'+hsEsc(current)+'">原目标（当前不可再使用）</option>':'')+
    options.map(g=>'<option value="'+hsEsc(g.id)+'" '+(g.id===current?'selected':'')+'>'+hsEsc(g.name)+(g.visibility==='private'?' · 我的':' · 公共')+'</option>').join('');
}
const invalidGoal=(rows,options)=>rows.some(r=>r.goalId&&!options.some(g=>g.id===r.goalId));
const lockedDraft=()=>!!editingDraft&&criteriaLocked;
function itemRow(it, i) {
  return `<div class="qrow" data-i="${i}">
    <textarea data-f="prompt" placeholder="题面">${hsEsc(it.prompt)}</textarea>
    <textarea data-f="referenceAnswer" placeholder="教师参考答案（学生不可见；可空）">${hsEsc(it.referenceAnswer||'')}</textarea>
    <input data-f="hint" value="${hsEsc(it.hint || '')}" placeholder="提示（分层支持，学生可见；可空）" style="width:100%;margin-top:6px">
    <div class="qmeta">
      <select data-f="itemType">${sel(TYPES, it.itemType)}</select>
      <select data-f="difficulty">${sel(DIFFS, it.difficulty)}</select>
      <input data-f="variantKey" value="${hsEsc(it.variantKey || 'base')}" style="width:90px" title="变体">
      <select data-f="goalId">${goalOptionsHtml(goals,it.goalId)}</select>
      <input data-f="examMethod" value="${hsEsc(it.examMethod || '')}" placeholder="考法（难题必填）" style="width:150px">
      <button class="secondary" data-act="del">删除</button>
    </div>
  </div>`;
}


const bankOrigin=new WeakMap();
let visibleBankQuestions=[],selectionDialogGoingToEditor=false;
const currentRows=()=>editingDraft?draftRows:items;
function bankAlreadySelected(q){
  return currentRows().some(row=>bankOrigin.get(row)===q.id||(String(row.prompt).trim()===String(q.prompt).trim()&&(row.variantKey||'base')==='base'));
}
function syncBankSelection(){
  const list=$('bankList');if(!list)return;
  for(const b of list.querySelectorAll('[data-add]')){
    const q=visibleBankQuestions.find(q=>q.id===b.dataset.add);if(!q)continue;
    const selected=bankAlreadySelected(q);b.disabled=selected||savingNewDraft||lockedDraft();b.textContent=selected?'✓ 已选':'添加';b.setAttribute('aria-label',selected?'已选入当前卷面':'加入当前卷面');
    b.classList.toggle('bank-added',selected);
  }
}
function updateComposeBadge(){
  const count=String(currentRows().length);
  const badge=$('composeSelectedCount');if(badge)badge.textContent=count;
  const quick=$('bankSelectedCount');if(quick)quick.textContent=count;
  syncBankSelection();
  if($('bankSelectedDialog')?.open)renderSelectionSummary();
}
function renderSelectionSummary(){
  const rows=currentRows(),root=$('bankSelectedList');
  $('bankSelectedTitle').textContent='已选题目 · '+rows.length;
  root.innerHTML=rows.map((row,i)=>'<article class="selection-row"><div class="selection-copy"><span class="selection-index">'+(i+1).toString().padStart(2,'0')+'</span><div><p>'+hsEsc(row.prompt||'（未填写题面）')+'</p><small>'+hsEsc(row.difficulty||'未分类')+' · '+hsEsc(row.itemType||'题目')+'</small></div></div><button type="button" class="ghost small" data-remove-selected="'+i+'" aria-label="移除第 '+(i+1)+' 题">移除</button></article>').join('')||'<p class="muted selection-empty">还未选择题目。在题库中点击添加即可。</p>';
  for(const button of root.querySelectorAll('[data-remove-selected]')){button.disabled=savingNewDraft||lockedDraft();button.onclick=()=>{
    if(lockedDraft()||savingContent||savingNewDraft||publishing||previewing)return;
    const i=Number(button.dataset.removeSelected);currentRows().splice(i,1);
    if(editingDraft){markDraftDirty();renderDraftRows();}else renderItems();
    const remain=root.querySelectorAll('[data-remove-selected]');(remain[Math.min(i,remain.length-1)]||$('bankSelectedClose')).focus();
  };}
  const counts=$('bankSelectedMix');
  counts.textContent=DIFFS.map(d=>d+' '+rows.filter(r=>r.difficulty===d).length).join(' · ');
}

function switchComposeTab(tab,focus=false){
  const bank=tab==='bank';
  for(const [key,on] of [['bank',bank],['editor',!bank]]){const button=$('composeTab-'+key),panel=$('composePanel-'+key);button.setAttribute('aria-selected',String(on));button.tabIndex=on?0:-1;panel.hidden=!on;if(on&&focus)button.focus();}
  updateComposeBadge();
  if(bank){const root=$('bankPager');const saved=hsPagerState.get(root);if(saved)hsRenderPager(root,saved.view,saved.onChange);}
}
function updateMixStats(rows,countId,mixId,min=null){
  updateComposeBadge();
  $(countId).textContent='已选 '+rows.length+' 题'+(min===null?'':'（至少 '+min+' 题）');
  $(mixId).innerHTML=DIFFS.map(d=>'<span class="difficulty-pill"><i></i>'+d+' <b>'+rows.filter(r=>r.difficulty===d).length+'</b></span>').join('');
}
function setNewDraftBusy(busy){
  savingNewDraft=busy;
  for(const control of $('editorCard').querySelectorAll('button,input,textarea,select'))control.disabled=busy;
  const classPicker=$('taskClassSelect');if(classPicker)classPicker.disabled=busy;
  syncBankSelection();if($('bankSelectedDialog')?.open)renderSelectionSummary();
}
function renderItems() {
  $('itemsBox').innerHTML = items.map(itemRow).join('') || '<p class="muted">还没有题目：从左侧题库添加，或手编一题。</p>';
  const min = quotas?.minItems ?? 8;
  updateMixStats(items,'countLine','difficultyStats',min);
  $('itemsBox').querySelectorAll('.qrow').forEach((row) => {
    const i = Number(row.dataset.i);
    row.querySelectorAll('[data-f]').forEach((el) => {
      el.oninput = () => { if(!savingNewDraft)items[i][el.dataset.f]=el.value; };
      el.onchange = () => { if(savingNewDraft)return;items[i][el.dataset.f]=el.value;updateMixStats(items,'countLine','difficultyStats',quotas?.minItems??8); };
    });
    row.querySelector('[data-act="del"]').onclick = () => { if(savingNewDraft)return;items.splice(i, 1); renderItems(); };
  });
  if(savingNewDraft)setNewDraftBusy(true);
}

function renderBankPrompt(value,preview=false) {
 const text=String(value??''),lines=text.split(/\r?\n/);const fence=String.fromCharCode(96).repeat(3);
 const codeAt=lines.findIndex(line=>line.startsWith(fence)||/^(?:\s{2,}\S|(?:for|while|if|elif|else|def|return|print)\b|[A-Za-z_]\w*(?:\[[^\]]+\])?\s*=(?!=))/.test(line));
 if(codeAt<0)return '<div class="bank-prose">'+hsEsc(text)+'</div>';
 const prose=lines.slice(0,codeAt).join('\n'),code=lines.slice(codeAt).filter(line=>!line.startsWith(fence)).join('\n');
 return (prose?'<div class="bank-prose">'+hsEsc(prose)+'</div>':'')+'<pre class="bank-code'+(preview?' preview':'')+'"><code>'+hsEsc(code)+'</code></pre>';
}
let bankPage=1, bankFilterKey=null, bankEpoch=0;
async function loadBank() {
  const qs = new URLSearchParams();
  if ($('bankUnit').value) qs.set('unit', $('bankUnit').value);
  if ($('bankDiff').value) qs.set('difficulty', $('bankDiff').value);
  if ($('bankQ').value.trim()) qs.set('q', $('bankQ').value.trim());
  const filterKey=qs.toString(), epoch=++bankEpoch;
  if(filterKey!==bankFilterKey){bankPage=1;bankFilterKey=filterKey;}
  const { questions, units } = await hsApi(`/api/teacher/question-bank?${qs}`);
  if(epoch!==bankEpoch)return;
  if (!$('bankUnit').dataset.filled) {
    $('bankUnit').innerHTML = '<option value="">全部单元</option>' + units.map((u) => `<option>${hsEsc(u)}</option>`).join('');
    if(units.includes(qs.get('unit'))) $('bankUnit').value=qs.get('unit');
    $('bankUnit').dataset.filled = '1';
  }
  $('bankCount').textContent=questions.length+' 道题';
  renderBank(questions);
}
function bankSourceLabel(q){
  return q.source==='leetcode-adapted-v1'?'LeetCode · 改编':q.source?'合成教学题 · 公共':q.personal?'个人题库':'公共素材';
}
function officialLeetCodeUrl(q){
  if(q.source!=='leetcode-adapted-v1')return null;
  const match=String(q.prompt||'').match(/官方原题：[ \t]*(https:\/\/leetcode\.(?:com|cn)\/problems\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/description)?\/?)(?=[）)\s]|$)/);
  if(!match)return null;
  try{const u=new URL(match[1]);return u.protocol==='https:'&&['leetcode.com','leetcode.cn'].includes(u.hostname)&&!u.username&&!u.password&&!u.port&&!u.search&&!u.hash&&/^\/problems\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/description)?\/?$/.test(u.pathname)?u.href:null;}catch{return null;}
}
function bankOriginalLink(q){
  const url=officialLeetCodeUrl(q);
  return url?'<a class="action-link bank-original-link" href="'+hsEsc(url)+'" target="_blank" rel="noopener noreferrer">查看 LeetCode 官方原题 <span aria-hidden="true">↗</span></a>':'';
}
function renderBank(questions) {
  const view=hsPageSlice(questions,bankPage,18);bankPage=view.page;visibleBankQuestions=view.rows;
  $('bankList').classList.toggle('bank-short',view.rows.length<=3);
  $('bankList').innerHTML = view.rows.map((q,i) => `<article class="bank-item">
      <div class="bank-card-head"><div class="bank-identity"><span class="bank-ordinal">${String(view.start+i).padStart(2,'0')}</span><div><span class="bank-kind">${hsEsc(q.itemType)}</span><span class="bank-unit">${hsEsc(q.unit)}</span></div></div><span class="bank-difficulty" data-level="${DIFFS.indexOf(q.difficulty)}">${hsEsc(q.difficulty)}</span></div>
      <div class="bank-prompt bank-preview">${renderBankPrompt(q.prompt,true)}</div>
      <div class="bank-meta"><span class="bank-source">${bankSourceLabel(q)}</span>${q.source==='leetcode-adapted-v1'&&q.concept?`<span class="bank-method">${hsEsc(q.concept)}</span>`: ''}${q.examMethod ? `<span class="bank-method" title="考法">${hsEsc(q.examMethod)}</span>`:''}</div>
      <details class="bank-detail"><summary>查看完整题目</summary><div class="bank-full">${renderBankPrompt(q.prompt)}${bankOriginalLink(q)}${q.hint?`<div class="muted">提示：${hsEsc(q.hint)}</div>`:''}${q.referenceAnswer?`<div class="bank-answer"><strong>教师参考答案</strong>${renderBankPrompt(q.referenceAnswer)}</div>`:''}</div></details>
      <div class="bank-actions">
        <div class="bank-manage">${q.editable===false ? '' : `<button type="button" class="ghost small" data-edit="${q.id}">编辑</button><button type="button" class="ghost small" data-delbank="${q.id}">删除</button>`}</div>
        <button type="button" class="secondary" data-add="${q.id}">添加</button>
      </div>
    </article>`).join('') || '<p class="muted">题库无匹配题目。</p>';
  $('bankList').querySelectorAll('[data-add]').forEach((b) => {
    b.onclick = () => {
      const q = questions.find((x) => x.id === b.dataset.add);
      if(!q||bankAlreadySelected(q)||savingNewDraft||lockedDraft())return;
      const row={
        prompt: q.prompt, itemType: q.itemType, difficulty: q.difficulty,
        examMethod: q.examMethod || '', hint: q.hint || '', referenceAnswer:q.referenceAnswer||'', variantKey: 'base', goalId: '',
      };
      bankOrigin.set(row,q.id);
      if(editingDraft){if(savingContent||publishing||previewing)return;draftRows.push(row);markDraftDirty();renderDraftRows();}else{items.push(row);renderItems();}
      hsToast('已添加到当前卷面');
    };
  });
  syncBankSelection();
  hsRenderPager($('bankPager'),view,page=>{bankPage=page;renderBank(questions);const pane=$('bankList').closest('.bank-scroll');if(pane&&pane.scrollHeight>pane.clientHeight&&getComputedStyle(pane).overflowY==='auto'){pane.scrollTop=0;}else if($('bankList').getBoundingClientRect().top<0){$('bankList').scrollIntoView({block:'start'});}});
  // 题库管理（I-31）：编辑回填下方表单；删除两步确认（与草稿删除同式）
  $('bankList').querySelectorAll('[data-edit]').forEach((b) => {
    b.onclick = () => fillBankForm(questions.find((x) => x.id === b.dataset.edit));
  });
  $('bankList').querySelectorAll('[data-delbank]').forEach((b) => {
    b.onclick = async () => {
      if (b.dataset.armed !== '1') {
        b.dataset.armed = '1';
        b.textContent = '确认删除？';
        return;
      }
      try {
        await hsApi(`/api/teacher/question-bank/${b.dataset.delbank}`, { method: 'DELETE' });
        hsToast('题目已删除');
        if (bankEditing === b.dataset.delbank) clearBankForm();
        loadBank();
      } catch (e) { hsToast(`删除失败：${e.message}`); }
    };
  });
}

let bankEditing = null;

function fillBankForm(q) {
  if (!q) return;
  bankEditing = q.id;
  $('bankForm').open=true;
  $('bankFormTitle').textContent = '编辑题目';
  $('bankFUnit').value = q.unit || '';
  $('bankFPrompt').value = q.prompt || '';
  $('bankFType').value = q.itemType || '计算';
  $('bankFDiff').value = q.difficulty || '基础';
  $('bankFExam').value = q.examMethod || '';
  $('bankFHint').value = q.hint || '';
  $('bankFAnswer').value = q.referenceAnswer || '';
  $('bankFAnswer').disabled=q.personal===false;
  $('bankFAnswer').placeholder=q.personal===false?'公共素材的私人答案可在草稿中录入':'教师参考答案（本人可见）';
  $('bankFCancel').style.display = '';
  $('bankFPrompt').focus();
}

function clearBankForm() {
  bankEditing = null;
  $('bankFormTitle').textContent = '新增个人题目';
  $('bankFAnswer').disabled=false;
  $('bankFAnswer').placeholder='教师参考答案（本人可见）';
  for (const id of ['bankFUnit', 'bankFPrompt', 'bankFExam', 'bankFHint', 'bankFAnswer']) $(id).value = '';
  $('bankFType').value = '计算';
  $('bankFDiff').value = '基础';
  $('bankFCancel').style.display = 'none';
}

async function loadContext() {
  const epoch=++goalContextEpoch,requestedClass=classId,unit=$('unitIn').value.trim();
  goals=[];renderItems();
  if(!requestedClass||!unit)return;
  try{
    const data=await hsApi(`/api/teacher/build-context?classId=${encodeURIComponent(requestedClass)}&unit=${encodeURIComponent(unit)}`);
    if(epoch!==goalContextEpoch||requestedClass!==classId||unit!==$('unitIn').value.trim())return;
    goals=data.goals||[];renderItems();
  }catch(e){if(epoch===goalContextEpoch)hsToast('读取本单元目标失败：'+e.message);}
}

async function loadDrafts() {
  const scope=classId,epoch=++draftListEpoch;
  if(scope!==draftListClass){draftListClass=scope;draftListPage=1;}
  $('draftList').innerHTML='';
  if (!classId) { $('draftList').innerHTML = '<p class="muted">先在本页选择班级。</p>'; hsRenderPager($('draftPager'),hsPageSlice([],1),()=>{});return; }
  const { drafts } = await hsApi(`/api/teacher/drafts?classId=${encodeURIComponent(scope)}`);
  if(epoch!==draftListEpoch||scope!==classId)return;
  renderDraftList(drafts);
}
function renderDraftList(drafts){
  const view=hsPageSlice(drafts,draftListPage,8);draftListPage=view.page;
  $('draftList').innerHTML = view.rows.map((d) => `<div class="card" style="margin-bottom:8px">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
        <div><strong>${hsEsc(d.title)}</strong> <span class="muted">${hsEsc(d.unit || '')} · ${d.item_count} 题</span></div>
        <span class="chip ${d.status === 'draft' ? 'amber' : 'blue'} plain">${d.status === 'draft' ? '草稿' : '已发布'}</span>
      </div>
      ${d.status === 'draft' ? `<div style="margin-top:8px"><button class="secondary" data-open="${d.id}">打开</button> <button class="secondary" data-del="${d.id}">删除</button></div>` : ''}
    </div>`).join('') || '<p class="muted">暂无草稿。</p>';
  hsRenderPager($('draftPager'),view,page=>{draftListPage=page;renderDraftList(drafts)});
  $('draftList').querySelectorAll('[data-open]').forEach((b) => { b.onclick = () => { $('draftPanel').open=false;return openDraft(b.dataset.open).catch(e=>hsToast('打开草稿失败：'+e.message)); }; });
  // 草稿删除（I-32）：两步确认（首击改文案，再击执行），已发布草稿无删除入口
  $('draftList').querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = async () => {
      if (b.dataset.armed !== '1') {
        b.dataset.armed = '1';
        b.textContent = '确认删除？';
        return;
      }
      try {
        await hsApi(`/api/teacher/drafts/${b.dataset.del}`, { method: 'DELETE' });
        hsToast('草稿已删除');
        loadDrafts();
      } catch (e) { hsToast(`删除失败：${e.message}`); }
    };
  });
}

function cancelTicket(snapshot) {
  if(!snapshot) return Promise.resolve();
  return hsApi(`/api/teacher/drafts/${snapshot.draftId}/cancel-publish`,{
    method:'POST',body:JSON.stringify({confirmation:snapshot.confirmation})}).catch(()=>{});
}
function invalidatePublication() {
  selectionEpoch++;
  const old=previewState;
  previewState=null;
  $('publishPreview').hidden=true;
  $('confirmPublish').disabled=true;
  return cancelTicket(old);
}

function closeDetail() {
  if(savingContent||draftDirty){hsToast('请先保存草稿或放弃未保存的修改');return;}
  detailEpoch++;
  invalidatePublication();
  editingDraft=null;criteriaLocked=false;draftScopeIssue='';updateComposeBadge();
  $('detailCard').style.display='none';
  $('editorCard').style.display='';
}

function selectedRecipients() {
  return [...$('recipientList').querySelectorAll('[data-recipient]')].filter(row=>row.querySelector('[data-selected]').checked)
    .map(row=>({studentId:row.dataset.recipient,variantKey:row.querySelector('[data-variant]').value,
      support:{hints:row.querySelector('[data-hints]').checked}}));
}

let currentRecommendation=null, recommendationEpoch=0;
function resetRecommendation(){
  recommendationEpoch++;
  currentRecommendation=null;
  $('recommendStatus').textContent='仅依据本班最近一次同单元作业的有效判定；不会自动选择收件人或发布。';
  $('recommendLoad').disabled=false;
  for(const hint of $('recipientList').querySelectorAll('[data-recommendation]'))hint.textContent='';
}
async function loadRecommendations(){
  if(!editingDraft||draftScopeIssue||criteriaLocked||draftDirty||savingContent||publishing||previewing)return;
  const draftId=editingDraft.id,revision=editingDraft.revision,epoch=++recommendationEpoch;
  $('recommendLoad').disabled=true;$('recommendStatus').textContent='正在读取本地判定记录…';
  try{
    const {recommendation}=await hsApi('/api/teacher/drafts/'+draftId+'/recommend-recipients');
    if(epoch!==recommendationEpoch||editingDraft?.id!==draftId||draftDirty)return;
    if(recommendation.revision!==revision){resetRecommendation();hsToast('草稿已更新，请重新打开');return;}
    currentRecommendation=recommendation;
    const num=recommendation.recommendations.filter(r=>r.variantKey!==null).length;
    $('recommendStatus').textContent=(recommendation.source?'依据：'+recommendation.source.title+' · ':'')+num+' 人有建议，'+(recommendation.recommendations.length-num)+' 人待教师手动分配。请逐人审核。';
    for(const row of $('recipientList').querySelectorAll('[data-recipient]')){
      const r=recommendation.recommendations.find(r=>r.studentId===row.dataset.recipient);
      const box=row.querySelector('[data-recommendation]');
      box.textContent='';
      if(!r)continue;
      const badge=document.createElement('span');badge.className='chip '+(r.variantKey?'blue':'plain');
      badge.textContent=r.variantKey?'建议 '+r.variantKey+' · 待确认':'待人工分配';box.appendChild(badge);
      const reason=document.createElement('span');reason.className='muted';
      reason.textContent=r.reason+(r.evidence?' · 正确 '+r.evidence.correct+' / 部分正确 '+r.evidence.partial+' / 错误 '+r.evidence.wrong+' / 未判 '+r.evidence.unjudged:'');box.appendChild(reason);
      if(r.variantKey){
        const use=document.createElement('button');use.type='button';use.className='secondary small';use.textContent='采用建议';
        use.onclick=()=>{
          if(currentRecommendation!==recommendation||draftDirty||savingContent||publishing||previewing)return;
          row.querySelector('[data-variant]').value=r.variantKey;
          row.querySelector('[data-hints]').checked=r.hints;
          badge.textContent='已填入 '+r.variantKey+' · 待确认';
          invalidatePublication();
        };
        box.appendChild(use);
        for(const control of row.querySelectorAll('[data-variant],[data-hints]'))control.onchange=()=>{
          badge.textContent='建议 '+r.variantKey+' · 待确认';
          invalidatePublication();
        };
      }
    }
  }catch(e){if(epoch===recommendationEpoch){resetRecommendation();$('recommendStatus').textContent='读取失败：'+e.message;}}
  finally{if(epoch===recommendationEpoch)$('recommendLoad').disabled=false;}
}

function renderRecipientPage(page=1){
  const rows=[...$('recipientList').querySelectorAll('[data-recipient]')],view=hsPageSlice(rows,page,10);
  const visible=new Set(view.rows);for(const row of rows)row.style.display=visible.has(row)?'flex':'none';
  hsRenderPager($('composeRecipientPager'),view,renderRecipientPage);
}
function renderRecipients(students,variants) {
  const options=variants.map(v=>({key:v.variant,count:v.count}));
  $('recipientList').innerHTML=students.map(st=>`<div class="qrow" data-recipient="${hsEsc(st.id)}" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <label><input type="checkbox" data-selected style="width:auto"> ${hsEsc(st.display_name)}（${hsEsc(st.username)}）</label>
    <label>卷面 <select data-variant>${options.length!==1?'<option value="">请选择完整变体</option>':''}${options.map(o=>`<option value="${hsEsc(o.key)}">${hsEsc(o.key)} · ${o.count} 题</option>`).join('')}</select></label>
    <label><input type="checkbox" data-hints style="width:auto" checked> 提示支持</label>
    <div data-recommendation class="recommendation-row" aria-live="polite"></div>
  </div>`).join('')||'<p class="muted">本班尚无学生，无法发布。</p>';
  for(const row of $('recipientList').querySelectorAll('[data-recipient]')) {
    row.querySelector('[data-variant]').value=options.length===1?options[0].key:'';
    for(const control of row.querySelectorAll('input,select')) control.onchange=invalidatePublication;
  }
  renderRecipientPage();
  resetRecommendation();
  $('selectAllRecipients').onclick=()=>{for(const row of $('recipientList').querySelectorAll('[data-recipient]')) row.querySelector('[data-selected]').checked=true;invalidatePublication();};
  $('clearRecipients').onclick=()=>{for(const row of $('recipientList').querySelectorAll('[data-recipient]')) row.querySelector('[data-selected]').checked=false;invalidatePublication();};
}

function markDraftDirty() {
  if(lockedDraft())return;
  draftDirty=true;resetRecommendation();$('recommendLoad').disabled=true;invalidatePublication();$('publishBtn').disabled=true;
  $('saveContentBtn').disabled=false;$('contentStatus').textContent='有未保存的修改；保存后才能发布。';
  $('tierPreview').textContent='保存修改后重新查看各层实际卷面。';
  $('aiRevisionSend').disabled=true;
}
function renderTierPreview(variants) {
  const wrap=$('tierPreview');wrap.innerHTML='';
  for(const v of variants) {
    const rows=draftRows.filter(i=>i.variantKey==='base'||i.variantKey===v.variant);
    const details=document.createElement('details');details.className='card';details.setAttribute('data-tier',v.variant);
    const summary=document.createElement('summary');
    const mix=['基础','中等','困难'].map(k=>k+' '+rows.filter(i=>i.difficulty===k).length).join(' / ');
    summary.textContent=(v.variant==='base'?'公共卷':v.variant+' 卷')+' · '+v.count+' 题（'+mix+'）';
    details.appendChild(summary);
    const order=document.createElement('ol');
    for(const it of rows){const li=document.createElement('li');li.textContent=it.prompt+' · '+it.difficulty+(it.variantKey==='base'?' · 公共题':' · 本层专属');order.appendChild(li);}
    details.appendChild(order);wrap.appendChild(details);
  }
  if(!variants.length)wrap.textContent='没有符合冻结配额的完整卷面，暂不能发布。';
}
async function requestAIRevision() {
  if(!editingDraft||draftScopeIssue||criteriaLocked||!aiRevisionEnabled||draftDirty||savingContent||publishing)return;
  const itemIds=[...$('detailItems').querySelectorAll('[data-ai-revision-item]')].filter(x=>x.checked).map(x=>x.value);
  const intent=$('aiRevisionIntent').value.trim();
  if(!itemIds.length||!intent||!$('aiRevisionConsent').checked){hsToast('请选题、填写修订意图并确认发送所选题目内容');return;}
  const id=editingDraft.id,epoch=detailEpoch;
  $('aiRevisionSend').disabled=true;
  try{
    const result=await hsApi('/api/teacher/drafts/'+id+'/revision-request',{method:'POST',body:JSON.stringify({revision:editingDraft.revision,itemIds,intent,consent:true})});
    if(epoch!==detailEpoch)return;
    $('aiRevisionStatus').textContent=result.connected?'修订请求已排队，尚未生成建议。':'请求已排队，连接器尚未在线。';
    const link=document.createElement('a');link.className='action-link';link.setAttribute('href','/teacher.html');link.textContent='查看修订会话 →';
    link.onclick=()=>localStorage.setItem('hs_conversation:'+classId,result.conversationId);
    $('aiRevisionStatus').appendChild(link);
    $('aiRevisionConsent').checked=false;
    $('aiRevisionIntent').value='';
  }catch(e){$('aiRevisionStatus').textContent='未提交修订请求：'+e.message;}
  finally{if(epoch===detailEpoch)$('aiRevisionSend').disabled=false;}
}
async function loadRevisionProposal(id) {
  const {proposal}=await hsApi('/api/teacher/revision-proposals/'+id);
  if(!editingDraft||proposal.draftId!==editingDraft.id)return;
  const panel=$('revisionProposalPanel');panel.hidden=false;panel.innerHTML='';
  const title=document.createElement('h3');title.textContent='AI 修订建议';panel.appendChild(title);
  const text=document.createElement('p');
  text.textContent=({queued:'等待模型回复。原草稿未变。',pending:'仅为待确认建议，确认后才修改当前草稿；不会发布。',confirmed:'已应用修订。原版本已留痕。',discarded:'已放弃；没有修改草稿。',failed:'建议未通过校验；没有修改草稿。',expired:'请求已超过等待时限；未修改草稿。可重新请求。',stale:'草稿版本已改变，建议失效。'})[proposal.state]||'状态未知';
  panel.appendChild(text);
  const labels={prompt:'题面',referenceAnswer:'教师参考答案',hint:'提示',itemType:'题型',difficulty:'难度',examMethod:'考法'};
  for(const row of proposal.diff||[]){
    const block=document.createElement('div');block.className='qrow';
    const head=document.createElement('strong');head.textContent='原第 '+row.ordinal+' 题 · '+row.variantKey;block.appendChild(head);
    for(const change of row.changes){
      const label=document.createElement('div');label.textContent=labels[change.field]||change.field;label.className='muted';
      const before=document.createElement('div');before.textContent='改前：'+(change.before||'（空）');before.style.whiteSpace='pre-wrap';
      const after=document.createElement('div');after.textContent='改后：'+(change.after||'（空）');after.style.whiteSpace='pre-wrap';
      block.append(label,before,after);
    }
    panel.appendChild(block);
  }
  if(!draftScopeIssue&&!criteriaLocked&&(proposal.state==='queued'||proposal.state==='pending')){
    const refresh=document.createElement('button');refresh.className='secondary';refresh.textContent='刷新提案状态';refresh.onclick=()=>loadRevisionProposal(id).catch(e=>hsToast(e.message));panel.appendChild(refresh);
    const discard=document.createElement('button');discard.className='secondary';discard.textContent='放弃提案';
    discard.onclick=async()=>{discard.disabled=true;try{await hsApi('/api/teacher/revision-proposals/'+id+'/discard',{method:'POST',body:'{}'});await loadRevisionProposal(id);}catch(e){hsToast(e.message);discard.disabled=false;}};
    panel.appendChild(discard);
    if(proposal.state==='pending'){
      const approve=document.createElement('button');approve.setAttribute('id','applyRevisionProposal');approve.textContent='确认应用修订（不发布）';
      approve.onclick=async()=>{
        if(draftDirty||savingContent||savingNewDraft||publishing){hsToast('请先保存或放弃手工修改，再处理提案。');return;}
        approve.disabled=true;discard.disabled=true;
        try{
          await hsApi('/api/teacher/revision-proposals/'+id+'/confirm',{method:'POST',body:JSON.stringify({confirmation:proposal.confirmation})});
          const draftId=proposal.draftId;await openDraft(draftId);await loadRevisionProposal(id);await loadDrafts();
        }catch(e){hsToast('修订未应用：'+e.message);await loadRevisionProposal(id).catch(()=>{});}
      };
      panel.appendChild(approve);
    }
  }
}
function renderDraftRows() {
  updateMixStats(draftRows,'draftCountLine','draftDifficultyStats');
  $('detailItems').innerHTML=draftRows.map((it,i)=>`<div class="qrow" data-draft-row="${i}">
    <strong>题目 ${i+1}</strong>
    ${aiRevisionEnabled&&it.id?`<label><input type="checkbox" data-ai-revision-item value="${hsEsc(it.id)}" style="width:auto"> 交给 AI 提出修改建议</label>`:''}
    <textarea data-draft-field="prompt" placeholder="题面">${hsEsc(it.prompt)}</textarea>
    <label>教师参考答案（学生不可见，可空）</label><textarea data-draft-field="referenceAnswer" placeholder="标准答案、参考步骤或判分要点">${hsEsc(it.referenceAnswer||'')}</textarea>
    <label>学生提示（仅在提示支持开启时显示）</label><textarea data-draft-field="hint">${hsEsc(it.hint||'')}</textarea>
    <div class="qmeta">
      <label>题型 <select data-draft-field="itemType">${sel([...new Set([...TYPES,it.itemType])],it.itemType)}</select></label>
      <label>难度 <select data-draft-field="difficulty">${sel([...new Set([...DIFFS,it.difficulty])],it.difficulty)}</select></label>
      <label>层级 <input data-draft-field="variantKey" value="${hsEsc(it.variantKey)}" style="width:85px"></label>
      <label>目标 <select data-draft-field="goalId">${goalOptionsHtml(draftGoals,it.goalId)}</select></label>
      <label>考法 <input data-draft-field="examMethod" value="${hsEsc(it.examMethod||'')}"></label>
      <button class="secondary" data-draft-delete>删除此题</button>
    </div></div>`).join('')||'<p class="muted">暂无题目</p>';
  for(const row of $('detailItems').querySelectorAll('[data-draft-row]')){
    const i=Number(row.dataset.draftRow);
    for(const control of row.querySelectorAll('[data-draft-field]')){
      const key=control.dataset.draftField;
      if(control.tagName.toLowerCase()==='select')control.value=draftRows[i][key]||'';
      control.oninput=control.onchange=()=>{if(lockedDraft())return;draftRows[i][key]=control.value;markDraftDirty();updateMixStats(draftRows,'draftCountLine','draftDifficultyStats');};
    }
    row.querySelector('[data-draft-delete]').onclick=()=>{if(lockedDraft())return;draftRows.splice(i,1);markDraftDirty();renderDraftRows();};
  }
  if(lockedDraft())for(const control of $('detailItems').querySelectorAll('textarea,input,select,button'))control.disabled=true;
}
async function saveDraftContent() {
  if(!editingDraft||criteriaLocked||!draftDirty||savingContent||publishing)return;
  if(invalidGoal(draftRows,draftGoals)){hsToast('请先将所有旧目标替换为本单元可用目标，或取消绑定。');return;}
  const draft=editingDraft,epoch=detailEpoch;
  savingContent=true;$('saveContentBtn').disabled=true;
  const controls=[$('editDraftTitle'),$('addDraftItem'),$('discardContentBtn'),...$('detailItems').querySelectorAll('textarea,input,select,button')];
  controls.forEach(c=>c.disabled=true);
  let saved=false;
  try {
    await hsApi('/api/teacher/drafts/'+draft.id,{method:'PUT',body:JSON.stringify({expectedRevision:draft.revision,title:$('editDraftTitle').value.trim(),items:draftRows})});
    saved=true;
    if(epoch!==detailEpoch)return;
    draftDirty=false;savingContent=false;
    await openDraft(draft.id);$('contentStatus').textContent='草稿已保存，旧版本已保留。请重新确认分配。';await loadDrafts();
  }catch(e){$('contentStatus').textContent=saved?'草稿已保存，但刷新失败：'+e.message+'。请重新打开草稿。':'保存失败：'+e.message+'。修改仍保留。';}
  finally{savingContent=false;if(draftDirty&&epoch===detailEpoch){$('saveContentBtn').disabled=false;controls.forEach(c=>c.disabled=false);}}
}

async function openDraft(id) {
  if(savingNewDraft){hsToast('请等待新草稿保存完成');return;}
  if(publishing||savingContent) return;
  if(draftDirty){hsToast('请先保存草稿或放弃未保存的修改');return;}
  const epoch=++detailEpoch;
  invalidatePublication();
  editingDraft=null;
  const {draft,items:rows,publishableVariants,aiRevisionEnabled:enabled,scopeIssue,criteriaLocked:locked}=await hsApi(`/api/teacher/drafts/${id}`);
  if(epoch!==detailEpoch||savingNewDraft) return;
  if(draft.class_id!==classId) throw new Error('此草稿不属于所选班级，请选择草稿所在班级。');
  if(draft.status!=='draft') throw new Error('此草稿已发布，请在作业页查看。');
  const {students}=await hsApi(`/api/teacher/classes/${draft.class_id}/students`);
  if(epoch!==detailEpoch||draft.class_id!==classId||savingNewDraft) return;
  let goalOptions=[];
  if(draft.unit)goalOptions=(await hsApi('/api/teacher/build-context?classId='+encodeURIComponent(classId)+'&unit='+encodeURIComponent(draft.unit))).goals||[];
  if(epoch!==detailEpoch||draft.class_id!==classId)return;
  editingDraft=draft;draftDirty=false;draftGoals=goalOptions;draftScopeIssue=typeof scopeIssue==='string'?scopeIssue:'';criteriaLocked=locked===true;aiRevisionEnabled=!!enabled&&!draftScopeIssue&&!criteriaLocked;
  $('aiRevisionSection').hidden=!aiRevisionEnabled;$('aiRevisionSend').disabled=false;$('aiRevisionStatus').textContent='';$('aiRevisionIntent').value='';$('aiRevisionConsent').checked=false;$('revisionProposalPanel').hidden=true;
  draftRows=rows.map(it=>({id:it.id,prompt:it.prompt,referenceAnswer:it.reference_answer||'',hint:it.hint||'',itemType:it.item_type,difficulty:it.difficulty,variantKey:it.variant_key,goalId:it.goal_id||'',examMethod:it.exam_method||''}));
  $('editDraftTitle').value=draft.title;
  $('contentStatus').textContent='已保存版本 '+(draft.revision+1)+' · 单元与判据版本保持冻结';
  $('draftScopeIssue').hidden=!draftScopeIssue;$('draftScopeIssue').textContent=draftScopeIssue;
  $('editDraftTitle').disabled=criteriaLocked;$('addDraftItem').disabled=criteriaLocked;$('discardContentBtn').disabled=criteriaLocked;
  $('saveContentBtn').disabled=true;$('publishBtn').disabled=!!draftScopeIssue||criteriaLocked;
  $('dueIn').value='';
  renderRecipients(students,publishableVariants);
  $('dueIn').disabled=!!draftScopeIssue||criteriaLocked;$('recommendLoad').disabled=!!draftScopeIssue||criteriaLocked;
  for(const control of $('recipientList').querySelectorAll('input,select,button'))control.disabled=!!draftScopeIssue||criteriaLocked;
  $('editorCard').style.display = 'none';
  $('detailCard').style.display = '';
  $('detailTitle').textContent = draft.title;
  renderDraftRows();renderTierPreview(publishableVariants);switchComposeTab('editor');
}

function renderCompose() {
  $('composeRoot').innerHTML = `<div class="compose-segment" role="tablist" aria-label="出题功能"><button type="button" id="composeTab-bank" role="tab" aria-controls="composePanel-bank" aria-selected="true">题库</button><button type="button" id="composeTab-editor" role="tab" aria-controls="composePanel-editor" aria-selected="false" tabindex="-1">组卷 <span id="composeSelectedCount" class="segment-count">0</span></button></div><div class="compose-cols"><section id="composePanel-bank" class="compose-bank" role="tabpanel" aria-labelledby="composeTab-bank"><div class="bank-scroll"><div class="bank-heading"><h2>题库 <span id="bankCount" class="muted"></span></h2><button id="bankSelectedOpen" type="button" class="bank-selection-trigger" aria-haspopup="dialog"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="16" rx="3"/><path d="M9 9h6M9 13h6M9 17h3"/></svg>已选题目 <span id="bankSelectedCount" class="segment-count">0</span></button></div><div class="bank-filter-panel"><div class="toolbar-filters"><select id="bankUnit"><option value="">全部单元</option></select>
          <select id="bankDiff"><option value="">全部难度</option>${DIFFS.map((d) => `<option>${d}</option>`).join('')}</select>
          <input id="bankQ" placeholder="关键词" aria-label="题目搜索">
        </div></div><details class="bank-form card" id="bankForm"><summary>＋ 新增个人题目 / 编辑题目</summary><div class="bank-form-body">
          <h4 style="margin:0 0 8px;font-size:14px" id="bankFormTitle">新增题目</h4>
          <input id="bankFUnit" placeholder="单元（如 函数与极限）" style="width:100%;margin-bottom:6px">
          <textarea id="bankFPrompt" placeholder="题面" style="width:100%;min-height:52px"></textarea>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
            <select id="bankFType">${TYPES.map((t) => `<option>${t}</option>`).join('')}</select>
            <select id="bankFDiff">${DIFFS.map((d) => `<option>${d}</option>`).join('')}</select>
            <input id="bankFExam" placeholder="考法（难题必填）" style="width:150px">
          </div>
          <input id="bankFHint" placeholder="提示（分层支持，学生可见；可空）" style="width:100%;margin-top:6px">
          <textarea id="bankFAnswer" placeholder="教师参考答案（学生不可见；可空）" style="width:100%;margin-top:6px;min-height:52px"></textarea>
          <div style="display:flex;gap:8px;margin-top:8px">
            <button id="bankFSave">保存到题库</button>
            <button class="secondary" id="bankFCancel" style="display:none">取消编辑</button>
          </div>
          <div class="muted" id="bankFMsg" style="margin-top:6px"></div>
        </div></details><div id="bankList"></div><div id="bankPager" class="roster-pager bank-pager" aria-label="题库分页"></div></div></section><section id="composePanel-editor" class="compose-editor" role="tabpanel" aria-labelledby="composeTab-editor" hidden><div class="editor-toolbar"><h2>卷面编辑</h2><div class="toolbar-tools"><details class="toolbar-disclosure" id="draftPanel"><summary>草稿记录</summary><div class="toolbar-pop"><h3>草稿与发布记录</h3><div id="draftList"></div><div id="draftPager" class="roster-pager" aria-label="草稿分页"></div></div></details><details class="toolbar-disclosure quota-settings" id="quotaSettings">
          <summary>配额设置</summary>
          <div class="toolbar-pop"><h3>班级默认出题配额</h3><div id="quotaRoot"></div></div>
        </details>
        </div></div><div class="card compose-editor-card" id="editorCard">
<div class="editor-title"><span>卷面信息</span><span class="editor-badge">新草稿</span></div><div class="editor-fields"><label>作业标题<input id="titleIn" placeholder="输入作业标题"></label><label>教学单元<input id="unitIn" placeholder="输入单元名称"></label></div>
          <div class="editor-unit-actions"><button class="ghost small" id="criteriaBtn" type="button" title="新标签打开，保留当前组卷内容">评价规则与目标 →</button></div>
<div class="editor-stats"><strong id="countLine"></strong><div id="difficultyStats" class="difficulty-stats"></div></div>
<div id="itemsBox" class="editor-items"></div>
          <div class="editor-actions">
            <button class="secondary" id="addBlank">＋ 手编一题</button>

            <span style="flex:1"></span>
            <button id="saveDraft">存草稿</button>
          </div>
          <div class="muted" id="saveMsg" style="margin-top:6px"></div>
        </div>
        <div class="card compose-editor-card" id="detailCard" style="display:none">
          <div class="editor-title"><span id="detailTitle"></span><span class="editor-badge">已存草稿</span></div><div class="editor-stats"><strong id="draftCountLine"></strong><div id="draftDifficultyStats" class="difficulty-stats"></div></div>
          <label>作业标题 <input id="editDraftTitle" style="width:100%"></label>
          <div id="detailItems"></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">
            <button class="secondary" id="addDraftItem">＋ 添加题目</button><button class="secondary" id="discardContentBtn">放弃未保存修改</button>
            <button id="saveContentBtn" disabled>保存草稿修改</button>
          </div><p class="muted" id="contentStatus"></p><p id="draftScopeIssue" class="error" role="status" hidden></p>
          <section id="aiRevisionSection" class="card" hidden><h3>AI 修订建议（合成教学演示）</h3><p class="muted">勾选已保存的原题，只允许提出内容、分类、提示与参考答案修改，不增删或改变层级/学习目标。</p><textarea id="aiRevisionIntent" placeholder="想怎样改这些题？"></textarea><label><input type="checkbox" id="aiRevisionConsent" style="width:auto"> 确认所选内容仅为合成演示题目；允许将其题面、提示、教师参考答案、目标与冻结配额发送给当前连接的模型。</label><button id="aiRevisionSend">生成待确认建议</button><p class="muted" id="aiRevisionStatus"></p></section>
          <section id="revisionProposalPanel" class="card" hidden></section>
          <div style="display:flex;gap:8px;margin-top:6px;align-items:center;flex-wrap:wrap">
            <label>截止时间 <input type="datetime-local" id="dueIn" style="width:200px"></label>
          </div>
          <h4 style="margin-top:14px">各层实际卷面预览</h4>
          <p class="muted">以下完整卷面包含公共题及本层专属题，题号从 1 开始。展开核对后再分配给学生。</p>
          <div id="tierPreview" class="grid" style="gap:6px"></div>
          <h4 style="margin-top:14px">分配学生与卷面</h4>
          <p class="muted">逐位选择收件人及变体；base 为共享题。提示支持关闭时不向该生展示题目提示。未选学生不会收到。</p>
          <div style="display:flex;gap:8px;margin:6px 0">
            <button class="secondary" id="selectAllRecipients">全选学生</button>
            <button class="secondary" id="clearRecipients">清空选择</button>
          </div>
          <div class="recommendation-panel">
            <div><strong>分层卷面建议</strong> <span class="chip blue">本地计算 · 待确认</span></div>
            <p id="recommendStatus" class="muted" role="status"></p>
            <button id="recommendLoad" class="secondary small">获取分层建议</button>
          </div>
          <div id="recipientList"></div><div id="composeRecipientPager" class="roster-pager" aria-label="收件人分页"></div>
          <div class="editor-actions">
            <button id="publishBtn">预览发布</button>
            <button class="secondary" id="backBtn">返回</button>
          </div>
          <div class="card" id="publishPreview" hidden style="margin-top:12px">
            <h4>请确认实际发布范围</h4><div id="publicationSummary"></div>
            <div style="display:flex;gap:8px;margin-top:8px">
              <button id="confirmPublish" disabled>确认发布</button>
              <button class="secondary" id="cancelPublish">取消</button>
            </div>
          </div>
        </div>
        </section></div><dialog id="bankSelectedDialog" class="selected-dialog" aria-labelledby="bankSelectedTitle"><div class="selection-head"><div><h2 id="bankSelectedTitle">已选题目</h2><p id="bankSelectedMix" class="muted"></p></div><button id="bankSelectedClose" type="button" class="ghost" aria-label="关闭已选题目">×</button></div><div id="bankSelectedList" class="selection-list"></div><div class="selection-footer"><button id="bankSelectedContinue" type="button" class="secondary">继续选题</button><button id="bankSelectedGo" type="button">进入组卷 →</button></div></dialog>`;
    {const dialog=$('bankSelectedDialog'),trigger=$('bankSelectedOpen');trigger.onclick=()=>{selectionDialogGoingToEditor=false;renderSelectionSummary();dialog.showModal();$('bankSelectedClose').focus();};const closeSummary=()=>{dialog.close();trigger.focus({preventScroll:true});};$('bankSelectedClose').onclick=$('bankSelectedContinue').onclick=closeSummary;dialog.addEventListener('cancel',e=>{e.preventDefault();closeSummary();});$('bankSelectedGo').onclick=()=>{selectionDialogGoingToEditor=true;dialog.close();switchComposeTab('editor',true);};dialog.addEventListener('close',()=>{if(!selectionDialogGoingToEditor)trigger.focus({preventScroll:true});});dialog.addEventListener('click',e=>{if(e.target===dialog){const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeSummary();}});}
    for(const key of ['bank','editor']){const button=$('composeTab-'+key);button.onclick=()=>switchComposeTab(key);button.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();switchComposeTab(e.key==='Home'?'bank':e.key==='End'?'editor':key==='bank'?'editor':'bank',true);}};}
    $('bankFSave').onclick = async () => {
      const body = {
        unit: $('bankFUnit').value.trim(), prompt: $('bankFPrompt').value,
        itemType: $('bankFType').value, difficulty: $('bankFDiff').value,
        examMethod: $('bankFExam').value.trim(), hint: $('bankFHint').value,
        referenceAnswer:$('bankFAnswer').value,
      };
      try {
        if (bankEditing) {
          await hsApi(`/api/teacher/question-bank/${bankEditing}`, { method: 'PUT', body: JSON.stringify(body) });
          $('bankFMsg').textContent = '已更新。';
        } else {
          await hsApi('/api/teacher/question-bank', { method: 'POST', body: JSON.stringify(body) });
          $('bankFMsg').textContent = '已加入题库。';
        }
        clearBankForm();
        // 单元下拉可能有新单元：清掉已填标记让 loadBank 重建
        delete $('bankUnit').dataset.filled;
        loadBank();
      } catch (e) { $('bankFMsg').textContent = `保存失败：${e.message}`; }
    };
    $('bankFCancel').onclick = () => { clearBankForm(); $('bankFMsg').textContent = ''; };
    $('addBlank').onclick = () => {
      if(savingNewDraft)return;
      items.push({ prompt: '', itemType: '计算', difficulty: '基础', examMethod: '', hint: '', variantKey: 'base', goalId: '' });
      renderItems();
    };
    $('criteriaBtn').onclick=()=>{const unit=$('unitIn').value.trim();if(!unit){hsToast('请先填写本次作业的单元');return;}window.open('/criteria.html?unit='+encodeURIComponent(unit),'_blank','noopener');};
    $('unitIn').onchange = loadContext;
    $('saveDraft').onclick = async () => {
      if(savingNewDraft)return;
      if (!classId) { hsToast('先在本页选择班级'); return; }
      if(invalidGoal(items,goals)){hsToast('请将旧目标替换为本单元可用目标，或取消绑定。');return;}
      ++detailEpoch;setNewDraftBusy(true);
      try {
        const out = await hsApi('/api/teacher/drafts', {
          method: 'POST',
          body: JSON.stringify({
            classId, title: $('titleIn').value.trim(), unit: $('unitIn').value.trim(),
            items: items.map((it) => ({
              prompt: it.prompt, itemType: it.itemType, difficulty: it.difficulty,
              examMethod: it.examMethod || undefined, hint: it.hint ?? '', referenceAnswer:it.referenceAnswer??'',
              variantKey: it.variantKey || 'base',
              goalId: it.goalId || undefined,
            })),
          }),
        });
        $('saveMsg').textContent = `已存草稿（${out.itemCount} 题）。`;
        items = [];
        renderItems();
        loadDrafts();
      } catch (e) { $('saveMsg').textContent = `存草稿失败：${e.message}`; }
      finally{setNewDraftBusy(false);}
    };
    $('editDraftTitle').oninput=$('editDraftTitle').onchange=markDraftDirty;
    $('addDraftItem').onclick=()=>{if(lockedDraft())return;draftRows.push({prompt:'',referenceAnswer:'',hint:'',itemType:'解答',difficulty:'基础',variantKey:'base',goalId:'',examMethod:''});markDraftDirty();renderDraftRows();};
    $('discardContentBtn').onclick=async()=>{if(!editingDraft||criteriaLocked||savingContent)return;const id=editingDraft.id;draftDirty=false;await openDraft(id).catch(e=>hsToast(e.message));};
    $('saveContentBtn').onclick=saveDraftContent;
    $('aiRevisionSend').onclick=requestAIRevision;
    $('backBtn').onclick=()=>{if(!publishing) closeDetail();};
    $('dueIn').onchange=invalidatePublication;
    $('dueIn').oninput=invalidatePublication;
    $('recommendLoad').onclick=loadRecommendations;
    $('cancelPublish').onclick=()=>{if(!publishing) return invalidatePublication();};
    $('publishBtn').onclick=async()=>{
      if(!editingDraft||criteriaLocked||draftScopeIssue||draftDirty||savingContent||publishing||previewing) return;
      invalidatePublication();
      const draftId=editingDraft.id, epoch=selectionEpoch;
      const recipients=selectedRecipients();
      if(!recipients.length||recipients.some(r=>!r.variantKey)){hsToast('请明确选择学生与每人的变体');return;}
      const dueVal=$('dueIn').value;
      if(dueVal&&!Number.isFinite(Date.parse(dueVal))){hsToast('截止时间无效');return;}
      const dueAt=dueVal?new Date(dueVal).toISOString():undefined;
      const body={dueAt,recipients};
      $('publishBtn').disabled=true;previewing=true;
      try{
        const {preview}=await hsApi(`/api/teacher/drafts/${draftId}/preview-publish`,{method:'POST',body:JSON.stringify(body)});
        if(epoch!==selectionEpoch||editingDraft?.id!==draftId){await cancelTicket({draftId,confirmation:preview.confirmation});return;}
        previewState={draftId,body,confirmation:preview.confirmation};
        $('publicationSummary').textContent=preview.draftTitle+' · '+preview.className+' · '+preview.recipients.length+' 人 · '+(preview.dueAt?'截止 '+new Date(preview.dueAt).toLocaleString():'无截止时间');
        for(const r of preview.recipients) {
          const line=document.createElement('div');
          line.textContent=r.displayName+'（'+r.username+'） · '+r.variantKey+' · '+r.itemCount+' 题 · '+(r.support.hints?'提示支持':'无提示支持');
          const suggestion=currentRecommendation?.recommendations.find(s=>s.studentId===r.studentId);
          if(suggestion?.variantKey){line.textContent+=' · '+(suggestion.variantKey===r.variantKey&&suggestion.hints===r.support.hints?'符合本地建议':'教师已调整建议');}
          $('publicationSummary').appendChild(line);
        }
        $('confirmPublish').textContent='确认发布给 '+preview.recipients.length+' 人';
        $('confirmPublish').disabled=false;
        $('publishPreview').hidden=false;
      }catch(e){hsToast('预览失败：'+e.message);}
      finally{previewing=false;$('publishBtn').disabled=false;}
    };
    $('confirmPublish').onclick=async()=>{
      const snapshot=previewState;
      if(!snapshot||criteriaLocked||draftScopeIssue||draftDirty||savingContent||publishing||editingDraft?.id!==snapshot.draftId) return;
      publishing=true;
      $('confirmPublish').disabled=true;
      try{
        await hsApi(`/api/teacher/drafts/${snapshot.draftId}/publish-confirmed`,{
          method:'POST',body:JSON.stringify({...snapshot.body,confirmation:snapshot.confirmation})});
        hsToast('已发布，可在作业页查看');
        if(editingDraft?.id===snapshot.draftId){previewState=null;closeDetail();}
        await loadDrafts().catch(()=>{});
      }catch(e){
        invalidatePublication();
        // A lost HTTP response does not prove publication failed. Check the
        // real draft state before asking the teacher to retry.
        try{
          const {draft}=await hsApi(`/api/teacher/drafts/${snapshot.draftId}`);
          if(draft.status==='published'){
            hsToast('已核实草稿已发布，请在作业页查看');
            if(editingDraft?.id===snapshot.draftId) closeDetail();
            await loadDrafts().catch(()=>{});
          }else hsToast('未发布：'+e.message+'，请重新预览');
        }catch{hsToast('发布结果待确认，请在作业页检查后再操作');}
      }
      finally{publishing=false;}
    };
    for (const id of ['bankUnit', 'bankDiff']) $(id).onchange = loadBank;
    $('bankQ').oninput = loadBank;
    renderItems();
    quotaEditor=hsMountQuotaForm($('quotaRoot'),{getClassId:()=>classId,onChanged:q=>{quotas=q;updateMixStats(items,'countLine','difficultyStats',q.minItems);}});
    quotaEditor.load();
    loadBank();
    loadContext();
    loadDrafts();
}

async function boot() {
  const shell = await hsInitShell('compose');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  const draftId=new URLSearchParams(location.search||'').get('draftId');
  let preferredId='';
  if(draftId&&/^[\w-]+$/.test(draftId)&&shell.classes.length>1){
    try{const {draft}=await hsApi('/api/teacher/drafts/'+encodeURIComponent(draftId));preferredId=draft.class_id;}catch(e){hsToast('无法打开草稿：'+e.message);}
  }
  classId=hsMountClassScope($('taskClassScope'),shell.classes,{preferredId,onChange:id=>{
    if(draftDirty||savingContent||savingNewDraft||publishing){hsToast('请先保存或放弃草稿修改，再选择班级');return false;}
    if($('detailCard'))closeDetail();
    classId=id;quotas=null;goals=[];renderItems();quotaEditor?.load();loadContext();loadDrafts();
  }});
  $('wrap').hidden = false;
  renderCompose();
  if(new URLSearchParams(location.search||'').get('settings')==='quota'){switchComposeTab('editor');$('quotaSettings').open=true;}
  if(draftId) {
    if(!/^[\w-]+$/.test(draftId)) hsToast('草稿链接无效。');
    else {await openDraft(draftId).catch(e=>hsToast('打开草稿失败：'+e.message));const proposalId=new URLSearchParams(location.search||'').get('revisionProposalId');if(proposalId&&/^[\w-]+$/.test(proposalId)&&editingDraft?.id===draftId)await loadRevisionProposal(proposalId).catch(e=>hsToast('打开提案失败：'+e.message));}
  }
}

window.addEventListener('beforeunload',e=>{if(draftDirty||savingContent||savingNewDraft){e.preventDefault();e.returnValue='';}});
boot();
