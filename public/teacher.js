// 教师会话页（I-13 壳 + I-17 改版 + I-19 单会话化）：左栏与其它教师页共用共享壳；
// 单会话模型（I-19 用户裁定）：没有新会话与会话列表，页面自动沿用最近一条会话，
// 没有则自动创建；斜杠命令确定性触发工具并结构化渲染结果，自然语言落库交 Vika。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
let conversationId = null;
let replyCursor=0, waiting=false, loadingReplies=false, sendEpoch=0;
const shownExpired=new Set();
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
    onClassChange: (id) => { if(currentClassId!==id){ currentClassId=id; location.reload(); } },
  });
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('chatView').hidden = false;
  currentClassId = shell.classId || currentClassId;
  const { commands } = await api('/api/teacher/commands');
  $('cmdList').innerHTML = commands.map((c) => `<option value="${esc(c.command)} ">${esc(c.description)}</option>`).join('');
  await ensureConversation();
  await loadHistory();
  scheduleReplies();
}


// 单会话：沿用最近一条（接口按 created_at DESC 返回，第一条即最近），没有则创建。
async function ensureConversation() {
  if (conversationId) return;
  const { conversations } = await api('/api/conversations');
  const match = conversations.find(c => (c.class_id || '') === currentClassId);
  if (match) { conversationId=match.id; return; }
  const { conversation } = await api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ classId: currentClassId || null, title: '会话' }),
  });
  conversationId = conversation.id;
}

// 历史回显（I-22）：用户消息与工具结果卡按落库原样重现；客户端临时气泡不落库、不回显。
function scheduleReplies() {
  if (!waiting || window.hsVikaPoll) return;
  window.hsVikaPoll=setTimeout(async()=>{
    window.hsVikaPoll=null;
    if (!loadingReplies && !document.hidden) await loadHistory(true);
    scheduleReplies();
  },2000);
}
async function loadHistory(onlyReplies=false) {
  if (!conversationId) return;
  const epoch=sendEpoch;
  loadingReplies=true;
  try {
    const { messages, pending, expired=[] } = await api(`/api/conversations/${conversationId}/messages`+(onlyReplies?'?replies=1&after='+replyCursor:''));
    if(epoch===sendEpoch) waiting=pending;
    for (const m of messages) {
      replyCursor=Math.max(replyCursor,m.seq);
      if (m.role === 'assistant') {
        if(m.workflow?.jobId) finishWorkflow(m.workflow.jobId);
        if (!m.proposal) { addMsg('note',m.content); continue; }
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
          try { const r=await api('/api/conversations/'+conversationId+'/confirm/'+m.id,{method:'POST',body:JSON.stringify({confirmation:m.publication?.confirmation})});
            addToolResult(TOOL_LABEL[m.proposal.tool],r.toolResult);
          } catch(e) { addMsg('note',e.message); button.disabled=false; }
        };
        bubble.appendChild(button);
      } else if (m.role === 'tool') {
        try { const t=JSON.parse(m.content);addToolResult(TOOL_LABEL[t.tool]||t.tool,t.result,{workflow:m.workflow,tool:t.tool,action:t.action}); } catch { /* 损坏记录 */ }
      } else if(onlyReplies) continue;
      else if (m.role === 'user') {
        if (m.content) addMsg('user', m.content);
        for (const a of m.attachments || []) addMsg('user', `📎 附件：${a.name}（${a.size} 字节，已随会话保存）`);
      }
    }
    for(const e of expired) if(!shownExpired.has(e.id)) {
      shownExpired.add(e.id);
      finishWorkflow(e.id);
      addMsg('note','请求「'+e.content.slice(0,80)+'」未收到回复，结果未知。已停止等待；不会自动重做。刷新会话可查看迟到回执。');
    }
  } catch { /* 下次轮询可重试 */ } finally { loadingReplies=false; }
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
  const content = $('input').value.trim();
  if (!content) return;
  await ensureConversation();
  // 发送状态可见：先显示用户消息，输入在成功前不清空，失败时原样保留并可重试。
  addMsg('user', content);
  $('sendBtn').disabled = true;
  $('sendStatus').textContent = '正在提交…';
  try {
    const data = await api(`/api/conversations/${conversationId}/messages`, {
      method: 'POST', body: JSON.stringify({ content }),
    });
    $('input').value = '';
    $('sendStatus').textContent = '';
    if (data.routed==='queued') { sendEpoch++; waiting=true; scheduleReplies(); }
    if (data.toolResult) {
      const cmd = content.trim().split(/\s+/)[0];
      addToolResult(cmd, data.toolResult);
    } else {
      addMsg('note',data.routed==='queued'
        ? (data.connected?'已排队，等待 Vika 回复。':'已排队，教学连接器尚未在线；未执行。')
        : '仅保存：本班未配置教学连接器。可继续使用 /check、/build、/assign。');
    }
  } catch (e) {
    $('input').value = content;
    $('sendStatus').textContent = `发送失败：${e.message}。内容已保留，点发送重试。`;
    addMsg('note', `发送失败：${e.message}（输入已保留）`);
  } finally {
    $('sendBtn').disabled = false;
  }
}
$('sendBtn').onclick = send;
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
document.querySelectorAll('#quickChips button').forEach((b) => {
  b.onclick = () => { $('input').value = b.dataset.fill; $('input').focus(); };
});

$('attachBtn').onclick = () => $('attach').click();
$('attach').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  await ensureConversation();
  const buf = await file.arrayBuffer();
  let binary = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  try {
    const data = await api(`/api/conversations/${conversationId}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ name: file.name, mime: file.type, contentBase64: btoa(binary) }),
    });
    addMsg('user', `📎 附件：${data.attachment.name}（${data.attachment.size} 字节，已随会话保存）`);
  } catch (err) { addMsg('note', `附件上传失败：${err.message}`); }
  e.target.value = '';
};

boot();
