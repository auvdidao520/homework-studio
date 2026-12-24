// 教师会话：本班会话记录可选择/新建，自然语言交 Vika；本地会话不等于独立模型上下文。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
let conversationId = null;
let replyCursor=0, waiting=false, loadingReplies=false, sendEpoch=0;
const shownExpired=new Set();
let viewEpoch=0,sending=false,attaching=false,switching=false,composing=false;
const statusById=new Map(),draftInputs=new Map();
const historyKey=()=> 'hs_conversation:'+currentClassId;
const workflowErrors=new Map();
let currentClassId = localStorage.getItem('hs_current_class') || '';

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${localStorage.getItem('hs_teacher_token') || ''}`, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
  return data;
}

async function boot() {
  const shell = await hsInitShell('chat', {
    onClassChange: (id) => { if(currentClassId!==id){ if(sending||attaching||switching){localStorage.setItem('hs_current_class',currentClassId);$('hsClassSelect').value=currentClassId;return;} currentClassId=id;location.reload(); } },
  });
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('chatView').hidden = false;
  currentClassId = shell.classId || currentClassId;
  const { commands } = await api('/api/teacher/commands');
  $('cmdList').innerHTML = commands.map((c) => `<option value="${esc(c.command)} ">${esc(c.description)}</option>`).join('');
  setComposerBusy(true);
  try{await ensureConversation();await loadHistory();scheduleReplies();}
  catch(e){$('conversationStatus').textContent='无法加载会话：'+e.message;}
  finally{setComposerBusy(false);}
}


function setComposerBusy(busy) {
  $('sendBtn').disabled=busy;$('newConversation').disabled=busy;$('conversationSelect').disabled=busy;$('attachBtn').disabled=busy;$('input').disabled=busy;
  for(const b of document.querySelectorAll('#quickChips button'))b.disabled=busy;
}
async function listConversations() {
  const {conversations}=await api('/api/conversations');
  const own=conversations.filter(c=>(c.class_id||'')===currentClassId);
  $('conversationSelect').innerHTML=own.map(c=>`<option value="${esc(c.id)}">${esc(c.preview||c.title||'会话')} · ${esc(new Date(c.created_at).toLocaleString())}</option>`).join('');
  if(conversationId)$('conversationSelect').value=conversationId;
  return own;
}
async function createConversation() {
  const {conversation}=await api('/api/conversations',{method:'POST',body:JSON.stringify({classId:currentClassId||null,title:'新会话'})});
  return conversation.id;
}
async function activateConversation(id) {
  if(conversationId)draftInputs.set(conversationId,$('input').value);
  viewEpoch++;clearTimeout(window.hsVikaPoll);window.hsVikaPoll=null;
  conversationId=id;localStorage.setItem(historyKey(),id);replyCursor=0;waiting=false;loadingReplies=false;shownExpired.clear();workflowErrors.clear();statusById.clear();
  $('conversationSelect').value=id;$('messages').innerHTML='<div class="welcome" id="welcome"><h2>从一次作业开始</h2></div>';
  $('input').value=draftInputs.get(id)||'';$('sendStatus').textContent='';
  await loadHistory();scheduleReplies();
}
async function switchConversation(id,create=false) {
  if(sending||attaching||switching)return;
  switching=true;setComposerBusy(true);
  try{
    if(create){id=await createConversation();await listConversations();}
    if(id&&id!==conversationId)await activateConversation(id);
  }catch(e){$('sendStatus').textContent='会话切换失败：'+e.message;}
  finally{switching=false;setComposerBusy(false);}
}
$('newConversation').onclick=()=>switchConversation(null,true);
$('conversationSelect').onchange=()=>switchConversation($('conversationSelect').value);
$('refreshConversation').onclick=async()=>{if(!sending&&!attaching&&!switching&&conversationId){switching=true;setComposerBusy(true);try{await activateConversation(conversationId);}finally{switching=false;setComposerBusy(false);}}};

function userBubble(content,id=null) {
  const bubble=addMsg('user',content);
  if(id){const status=document.createElement('div');status.className='message-delivery';bubble.appendChild(status);statusById.set(id,status);}
  return bubble;
}
function updateJob(id,state,connected=true) {
  const status=statusById.get(id);if(!status)return;
  status.textContent=state==='queued'?(connected?'已排队，等待 Vika 回复。':'已排队；连接器未在线。'):state==='delivered'?'连接器已领取，等待 Vika 回复（未确认执行）。':state==='expired'?'超时：结果未知，不会自动重做。':state==='replied'?'已收到回复。':state==='local'?'仅本地保存；未交给 AI。':'';
}

async function ensureConversation() {
  if (conversationId) return;
  const own=await listConversations();
  const saved=localStorage.getItem(historyKey());
  conversationId=own.find(c=>c.id===saved)?.id||own[0]?.id||await createConversation();
  localStorage.setItem(historyKey(),conversationId);
  if(!own.length)await listConversations();
  $('conversationSelect').value=conversationId;
}

// 历史回显（I-22）：用户消息与工具结果卡按落库原样重现；客户端临时气泡不落库、不回显。
function scheduleReplies() {
  if (!waiting || window.hsVikaPoll) return;
  const epoch=viewEpoch;
  window.hsVikaPoll=setTimeout(async()=>{
    window.hsVikaPoll=null;
    if(epoch!==viewEpoch)return;
    if (!loadingReplies && !sending && !document.hidden) await loadHistory(true);
    if(epoch===viewEpoch)scheduleReplies();
  },2000);
}
async function loadHistory(onlyReplies=false) {
  if (!conversationId) return;
  const epoch=sendEpoch,view=viewEpoch,id=conversationId;
  loadingReplies=true;
  try {
    const { messages, pending, expired=[],jobs=[],connected } = await api(`/api/conversations/${id}/messages`+(onlyReplies?'?replies=1&after='+replyCursor:''));
    if(view!==viewEpoch||id!==conversationId)return;
    if(epoch===sendEpoch) waiting=pending;
    $('conversationStatus').textContent=jobs.filter(j=>j.state!=='expired').length?jobs.filter(j=>j.state!=='expired').length+' 条等待回复':'当前没有待回复请求';
    for (const m of messages) {
      replyCursor=Math.max(replyCursor,m.seq);
      if (m.role === 'assistant') {
        if(m.workflow?.jobId){finishWorkflow(m.workflow.jobId);updateJob(m.workflow.jobId,'replied');}
        if (!m.proposal) { const bubble=addMsg('note',m.content);if(m.revisionProposal)attachRevisionLink(bubble,m.revisionProposal);continue; }
        const bubble=addMsg('note',(m.applied?'已执行：':'Vika 建议（尚未执行）：')+m.proposal.tool+'.'+m.proposal.action+'\n'+JSON.stringify(m.proposal.params,null,2));
        if(m.applied) continue;
        const button=document.createElement('button');
        if(m.proposal.action==='publish') {
          if(!m.publication) {
            const warning=document.createElement('div');
            warning.textContent='发布范围无效，请重新提出有效操作。';
            bubble.appendChild(warning);
            continue;
          }
          const p=m.publication;
          const detail=document.createElement('div');
          detail.textContent='草稿：'+p.draftTitle+'\n班级：'+p.className+'\n收件人：'+(p.allClass?'全班 ':'')+p.recipients.length+' 人\n'+p.recipients.map(r=>r.displayName+'（'+r.variantKey+'）').join('、');
          bubble.appendChild(detail);
          button.textContent='确认发布给 '+p.recipients.length+' 人';
        } else button.textContent='确认执行以上操作';
        button.onclick=async()=>{
          button.disabled=true;
          try { const r=await api('/api/conversations/'+id+'/confirm/'+m.id,{method:'POST',body:JSON.stringify({confirmation:m.publication?.confirmation})});
            if(view===viewEpoch)addToolResult(TOOL_LABEL[m.proposal.tool],r.toolResult);
          } catch(e) { if(view===viewEpoch){addMsg('note',e.message);button.disabled=false;} }
        };
        bubble.appendChild(button);
      } else if (m.role === 'tool') {
        try { const t=JSON.parse(m.content);addToolResult(TOOL_LABEL[t.tool]||t.tool,t.result,{workflow:m.workflow,tool:t.tool,action:t.action}); } catch { /* 损坏记录 */ }
      } else if(onlyReplies) continue;
      else if (m.role === 'user') {
        if (m.content){const bubble=userBubble(m.content,m.id);if(m.delivery==='local')updateJob(m.id,'local');if(m.revisionProposal)attachRevisionLink(bubble,m.revisionProposal);}
        for (const a of m.attachments || []) addMsg('user', `📎 附件：${a.name}（${a.size} 字节，仅本地保存；AI 未读取）`);
      }
    }
    for(const j of jobs)updateJob(j.id,j.state,connected);
    for(const e of expired) if(!shownExpired.has(e.id)) {
      shownExpired.add(e.id);
      finishWorkflow(e.id);
      addMsg('note','请求「'+e.content.slice(0,80)+'」未收到回复，结果未知。已停止等待；不会自动重做。刷新会话可查看迟到回执。');
    }
  } catch { if(view===viewEpoch)$('conversationStatus').textContent='记录同步失败，请刷新重试'; } finally { if(view===viewEpoch)loadingReplies=false; }
}

function attachRevisionLink(bubble,p) {
  const row=document.createElement('div'),a=document.createElement('a');
  a.href='/compose.html?draftId='+encodeURIComponent(p.draftId)+'&revisionProposalId='+encodeURIComponent(p.id);
  a.textContent=p.state==='pending'?'查看并确认修订建议 →':p.state==='queued'?'查看或取消修订请求 →':'查看修订提案状态 →';
  row.appendChild(a);bubble.appendChild(row);
}
function addMsg(cls, text) {
  $('welcome')?.remove();
  const div = document.createElement('div');
  div.className = `msg ${cls}`;
  div.textContent = text;
  $('messages').appendChild(div);
  div.scrollIntoView({ block: 'end' });
  return div;
}

const TOOL_LABEL = { homework_check: '/check 检查批改', homework_build: '/build 构建分层作业', homework_assign: '/assign 分发作业' };

// 工具结果结构化渲染：已知形状给摘要，未知形状给格式化 JSON。
function finishWorkflow(jobId) {
  for(const [key,cards] of workflowErrors) {
    if(!key.startsWith(jobId+'\u0000')) continue;
    for(const card of cards) setErrorState(card,'final');
    workflowErrors.delete(key);
  }
}
function setErrorState(card,state) {
  card.div.className='msg tool '+(state==='repaired'?'tool-repaired':state==='final'?'tool-failed':'tool-retry');
  card.head.textContent=state==='repaired'?'已修正的步骤 · '+card.command:state==='final'?'操作未成功 · '+card.command:'校验未通过 · 正在处理';
  card.summary.textContent=state==='repaired'?'这次校验未通过，但同一请求的后续操作已成功。':state==='final'?(card.message||'本次操作没有成功，请查看详情后重试。'):'工具没有执行，正在等待同一请求后续结果。';
  card.details.open=false;
}
function appendLink(body,href,label) {
  const row=document.createElement('div');
  row.className='tool-link';
  const a=document.createElement('a'); a.setAttribute('href',href); a.textContent=label+' →';
  row.appendChild(a); body.appendChild(row);
}
function appendDiagnostic(body,result,label='查看技术详情') {
  const details=document.createElement('details'); details.className='tool-diagnostic';
  const summary=document.createElement('summary'); summary.textContent=label;
  details.appendChild(summary);
  const pre=document.createElement('pre'); pre.textContent=JSON.stringify(result,null,2); details.appendChild(pre);
  body.appendChild(details); return details;
}
function addToolResult(command, result, meta={}) {
  $('welcome')?.remove();
  const div=document.createElement('div'); div.className='msg tool';
  const head=document.createElement('div'); head.className='tool-head'; head.textContent='工具结果 · '+command; div.appendChild(head);
  const body=document.createElement('div');
  const jobId=meta.workflow?.jobId;
  const key=jobId&&meta.tool&&meta.action?jobId+'\u0000'+meta.tool+'\u0000'+meta.action:null;
  const failed=result&&typeof result==='object'&&!!result.error;
  if(failed) {
    const summary=document.createElement('div'); body.appendChild(summary);
    const details=appendDiagnostic(body,result);
    const card={div,head,summary,details,command,message:typeof result.message==='string'?result.message:''};
    setErrorState(card,jobId&&!meta.workflow.completed?'retry':'final');
    if(key){const list=workflowErrors.get(key)||[];list.push(card);workflowErrors.set(key,list);}
  } else {
    // Only an authentic successful result from the same workflow and operation repairs prior errors.
    if(key&&result&&typeof result==='object'&&workflowErrors.has(key)){
      for(const card of workflowErrors.get(key))setErrorState(card,'repaired');
      workflowErrors.delete(key);
    }
    const lines=[];
    let link=null;
    if(result&&typeof result==='object'){
      if(result.draftId){
        lines.push('草稿已保存（'+String(result.draftId).slice(0,8)+'）；尚未发布。');
        if(Number.isSafeInteger(result.itemCount))lines.push('共保存 '+result.itemCount+' 道题（含各层共享及专属题目）。');
        link=['/compose.html?draftId='+encodeURIComponent(result.draftId),'查看草稿并编辑'];
      }else if('recipientCount' in result){
        lines.push('应交 '+result.recipientCount+' 人 · 已交 '+(result.submittedCount??0)+' 人');
        if(Array.isArray(result.items))lines.push('共 '+result.items.length+' 题，逐题讲评建议请在看板里查看。');
        if(Array.isArray(result.priorityReview)&&result.priorityReview.length)lines.push('优先核对 '+result.priorityReview.length+' 份（待判断或无法判断）。');
        link=['/dashboard.html','打开检查批改看板'];
      }else if(result.assignmentId){
        lines.push('已发布：作业 '+String(result.assignmentId).slice(0,8)+'，题目与评价版本已冻结。');
        link=['/assignments.html','查看已发布作业'];
      }else if(Array.isArray(result.students)){
        lines.push('共 '+result.students.length+' 位学生，作答情况请在看板或作业页查看。');
        link=['/dashboard.html','打开检查批改看板'];
      }
    }
    if(lines.length){for(const text of lines){const row=document.createElement('div');row.textContent=text;body.appendChild(row);}if(link)appendLink(body,...link);}
    else appendDiagnostic(body,result,'查看工具结果详情');
  }
  div.appendChild(body);$('messages').appendChild(div);div.scrollIntoView({block:'end'});
  return div;
}

async function send() {
  const submittedInput=$('input').value;
  const content=submittedInput.trim();
  if (!content||sending||switching||attaching) return;
  sending=true;setComposerBusy(true);
  $('sendStatus').textContent = '正在提交…';
  try {
    await ensureConversation();
    const id=conversationId;
    const data = await api(`/api/conversations/${id}/messages`, {
      method: 'POST', body: JSON.stringify({ content }),
    });
    userBubble(content,data.messageId||null);
    if($('input').value===submittedInput)$('input').value='';
    $('sendStatus').textContent = '';
    if(data.messageId&&data.routed==='queued')updateJob(data.messageId,'queued',data.connected);
    if(data.messageId&&data.routed==='stored')updateJob(data.messageId,'local');
    await listConversations().catch(()=>{});
    if (data.routed==='queued') { sendEpoch++; waiting=true; scheduleReplies(); }
    if (data.toolResult) {
      const cmd = content.trim().split(/\s+/)[0];
      addToolResult(cmd, data.toolResult);
    } else if(data.routed!=='queued') {
      addMsg('note','仅保存：本班未配置教学连接器。可使用本地页面工具。');
    }
  } catch (e) {
    if($('input').value===submittedInput)$('input').value=submittedInput;
    $('sendStatus').textContent = `发送未确认：${e.message}。内容已保留；刷新记录核实后再重试。`;
    addMsg('note', `发送失败：${e.message}（输入已保留）`);
  } finally {
    sending=false;setComposerBusy(false);
  }
}
$('sendBtn').onclick = send;
$('input').addEventListener('compositionstart',()=>{composing=true;});
$('input').addEventListener('compositionend',()=>{composing=false;});
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !composing && e.keyCode!==229) { e.preventDefault(); send(); }
});
document.querySelectorAll('#quickChips button').forEach((b) => {
  b.onclick = () => { $('input').value = b.dataset.fill; $('input').focus(); };
});

$('attachBtn').onclick = () => $('attach').click();
$('attach').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file||sending||switching||attaching) return;
  attaching=true;setComposerBusy(true);
  try {
  if(file.size>8*1024*1024)throw new Error('附件不能超过 8 MiB');
  await ensureConversation();
  const buf = await file.arrayBuffer();
  let binary = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const data = await api(`/api/conversations/${conversationId}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ name: file.name, mime: file.type, contentBase64: btoa(binary) }),
    });
    addMsg('user', `📎 附件：${data.attachment.name}（${data.attachment.size} 字节，仅本地保存；AI 未读取）`);
  } catch (err) { addMsg('note', `附件上传失败：${err.message}`); }
  finally{e.target.value='';attaching=false;setComposerBusy(false);}
};

boot();
