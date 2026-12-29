// 每个教师、班级一个持续聊天入口；旧记录保留其原始会话及真实 job 归属。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
let conversationId = null;
let replyCursor=0, waiting=false, loadingReplies=false, sendEpoch=0;
const shownExpired=new Set();
let viewEpoch=0,sending=false,attaching=false,composing=false;
const statusById=new Map(),seenMessages=new Set();

const workflowErrors=new Map();
const turns=new Map();let currentTurn=null,followMessages=true;
let currentClassId = '', scopeReady=false,scopeLoading=false,confirming=false,attachIntent=null,scopeStorageKey='';
const draftByClass=new Map();
let scopeHintTimer=null;
const sameView=(v,scope,id)=>v===viewEpoch&&scope===currentClassId&&(id===undefined||id===conversationId);
const operationBusy=()=>sending||attaching||confirming;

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
  const shell = await hsInitShell('chat');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('chatView').hidden = false;
  $('chatModeNote').hidden=shell.classes.length<=1;
  scopeStorageKey=shell.user?.id?'hs_chat_class:'+shell.user.id:'';
  let preferred='';
  try{if(scopeStorageKey)preferred=sessionStorage.getItem(scopeStorageKey)||'';}catch{}
  const initial=hsMountClassScope($('chatClassScope'),shell.classes,{preferredId:preferred,onChange:next=>{
    if(operationBusy()){showScopeHint('请等待当前提交完成后再切换班级。');return false;}
    if(waiting&&typeof window.confirm==='function'&&!window.confirm('本班还有等待回复的任务。切换后任务仍在原班继续，回到本班可查看结果。是否切换？'))return false;
    void openScope(next);return true;
  }});
  // Explicitly selected authorized classes alone can create/load conversations;
  // a stale or foreign stored class is ignored by hsMountClassScope.
  $('retryChatScope').onclick=()=>{if(currentClassId&&!operationBusy())void openScope(currentClassId);};
  setComposerBusy(true);
  const initialLoad=openScope(initial,{emptyMessage:shell.classes.length?'请先选择班级，查看该班会话。':'请先创建班级。'});
  try{const {commands}=await api('/api/teacher/commands');
    $('cmdList').innerHTML=commands.map(c=>`<option value="${esc(c.command)} ">${esc(c.description)}</option>`).join('');
  }catch{/* Commands are convenience only; history remains available. */}
  await initialLoad;
}

function showScopeHint(text){
  const box=$('chatScopeHint');clearTimeout(scopeHintTimer);
  box.textContent=text;box.hidden=!text;
  if(text)scopeHintTimer=setTimeout(()=>{box.hidden=true;box.textContent='';},4500);
}
function setComposerBusy(busy=false) {
  const disabled=busy||scopeLoading||!scopeReady||!currentClassId||operationBusy();
  $('sendBtn').disabled=disabled;$('attachBtn').disabled=disabled;$('input').disabled=disabled;
  for(const b of document.querySelectorAll('#quickChips button'))b.disabled=disabled;
  const select=$('taskClassSelect');if(select)select.disabled=operationBusy();
}
function clearScope(scope){
  if(currentClassId)draftByClass.set(currentClassId,{text:$('input').value,status:$('sendStatus').textContent});
  const hadDraft=!!$('input').value&&!!currentClassId&&scope!==currentClassId;
  const hadPending=waiting&&scope!==currentClassId;
  viewEpoch++;sendEpoch=0;replyCursor=0;waiting=false;loadingReplies=false;
  if(window.hsVikaPoll){clearTimeout(window.hsVikaPoll);window.hsVikaPoll=null;}
  seenMessages.clear();shownExpired.clear();statusById.clear();turns.clear();workflowErrors.clear();
  currentTurn=null;followMessages=true;composing=false;attachIntent=null;conversationId=null;
  scopeReady=false;scopeLoading=false;currentClassId=scope||'';
  $('messages').innerHTML='<div class="welcome" id="welcome"><div class="logo">分</div><h2>今天想处理什么作业？</h2></div>';
  const saved=draftByClass.get(currentClassId);
  $('input').value=saved?.text||'';fitComposer();$('attach').value='';
  $('sendStatus').textContent=saved?.status||'';$('conversationStatus').textContent='';$('retryChatScope').hidden=true;
  showScopeHint(hadPending?'原班任务继续处理，切回原班可查看结果。':hadDraft?'未发送内容已保留在原班，切回可继续编辑。':'');
}
async function openScope(scope,{emptyMessage='请先选择班级，查看该班会话。'}={}){
  if(operationBusy())return false;
  clearScope(scope);const view=viewEpoch,selected=currentClassId;
  try{if(scopeStorageKey){if(selected)sessionStorage.setItem(scopeStorageKey,selected);else sessionStorage.removeItem(scopeStorageKey);}}catch{}
  if(!selected){setComposerBusy(true);$('conversationStatus').textContent=emptyMessage;return true;}
  scopeLoading=true;setComposerBusy(true);$('conversationStatus').textContent='正在加载本班会话…';
  try{
    const id=await ensureConversation(view,selected);
    if(!id||!sameView(view,selected,id))return false;
    if(!await loadHistory())throw new Error('无法同步历史记录，请重试');
    if(!sameView(view,selected,id))return false;
    scopeReady=true;scheduleReplies();return true;
  }catch(e){
    if(sameView(view,selected)){$('conversationStatus').textContent='无法加载会话：'+e.message;$('retryChatScope').hidden=false;}
    return false;
  }finally{if(sameView(view,selected)){scopeLoading=false;setComposerBusy(false);}}
}
function userBubble(content,id=null,animate=false) {
  const bubble=addMsg('user',content,id,animate);
  if(id){const status=document.createElement('div');status.className='message-delivery';status.setAttribute('role','status');status.hidden=true;ownerTurn(id).response.appendChild(status);statusById.set(id,status);}
  return bubble;
}
function updateJob(id,state,connected=true) {
  const status=statusById.get(id);if(!status)return;
  const pending=state==='queued'||state==='delivered';
  const label=pending?(connected?'等待回复':'暂时离线，等待连接'):state==='local'?'已本地保存，未发送 AI。':state==='expired'?'等待已停止，结果未知。不会自动重做；刷新可查看迟到回复。':'';
  status.setAttribute('data-state',state);
  status.setAttribute('data-connected',String(!!connected));
  status.hidden=!label;
  if(status.textContent!==label){
    status.textContent='';
    const text=document.createElement('span');text.textContent=label;status.appendChild(text);
  }
}

async function ensureConversation(view=viewEpoch,scope=currentClassId) {
  if(!scope||!sameView(view,scope))return null;
  if(conversationId)return conversationId;
  const {conversation}=await api('/api/teacher/conversation',{method:'POST',body:JSON.stringify({classId:scope})});
  if(!sameView(view,scope))return null;
  if(!conversation?.id||conversation.classId!==scope)throw new Error('会话班级与当前选择不一致');
  conversationId=conversation.id;return conversationId;
}
async function syncAfterSend(view,scope,id){
  // A stale snapshot cannot advance another class's cursor or change its timer.
  while(sameView(view,scope,id)&&loadingReplies)await new Promise(r=>setTimeout(r,25));
  if(!sameView(view,scope,id))return;
  await loadHistory(true,true);
  if(sameView(view,scope,id))scheduleReplies();
}
// 历史回显（I-22）：用户消息与工具结果卡按落库原样重现；客户端临时气泡不落库、不回显。
function scheduleReplies() {
  if(!waiting||window.hsVikaPoll||!currentClassId||!conversationId)return;
  const view=viewEpoch,scope=currentClassId,id=conversationId;
  const timer=setTimeout(async()=>{
    if(window.hsVikaPoll===timer)window.hsVikaPoll=null;
    if(!sameView(view,scope,id))return;
    if(!loadingReplies&&!sending&&!attaching&&!confirming&&!document.hidden)await loadHistory(true);
    if(sameView(view,scope,id))scheduleReplies();
  },2000);
  window.hsVikaPoll=timer;
}
async function loadHistory(onlyReplies=false,forceFollow=false) {
  if(!conversationId||!currentClassId)return false;
  const epoch=sendEpoch,view=viewEpoch,id=conversationId,scope=currentClassId,cursor=onlyReplies?replyCursor:0;
  loadingReplies=true;
  try {
    const {messages,pending,expired=[],jobs=[],connected}=await api('/api/teacher/conversation/messages?classId='+encodeURIComponent(scope)+'&after='+cursor);
    if(!sameView(view,scope,id))return false;
    if(epoch===sendEpoch) waiting=pending;
    $('conversationStatus').textContent='';
    followMessages=forceFollow||!onlyReplies||nearBottom();
    const animateNew=onlyReplies&&followMessages;
    for (const m of messages) {
      replyCursor=Math.max(replyCursor,m.seq);if(seenMessages.has(m.id))continue;seenMessages.add(m.id);
      if (m.role === 'assistant') {
        if(m.workflow?.jobId){finishWorkflow(m.workflow.jobId);updateJob(m.workflow.jobId,'replied');}
        if (!m.proposal) { const bubble=addMsg('assistant',m.content,m.workflow?.jobId||m.id,animateNew);if(m.revisionProposal)attachRevisionLink(bubble,m.revisionProposal);continue; }
        const action=m.proposal.action==='publish'?'发布作业':m.proposal.action==='save_draft'?'保存作业草稿':m.proposal.tool+'.'+m.proposal.action;
        const bubble=addMsg('assistant',m.applied?'已执行：'+action:'建议'+action+'，等待你的确认。',m.workflow?.jobId,animateNew);
        if(m.proposal.action==='save_draft'){
          const info=document.createElement('div');info.textContent='草稿：'+(m.proposal.params.title||'未命名')+'；'+(m.proposal.params.items?.length??0)+' 条题库题目。';bubble.appendChild(info);
        }
        appendDiagnostic(bubble,m.proposal.params,'查看操作参数');
        if(m.applied){if(m.artifact?.draftId)showArtifact(ownerTurn(m.workflow?.jobId),{draftId:m.artifact.draftId},m.artifact,animateNew);continue;}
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
          if(!scopeReady||operationBusy()||!sameView(view,scope,id)||button.disabled)return;
          confirming=true;button.disabled=true;setComposerBusy(true);
          try {const r=await api('/api/conversations/'+m.conversationId+'/confirm/'+m.id,{method:'POST',body:JSON.stringify({confirmation:m.publication?.confirmation})});
            if(sameView(view,scope,id))addToolResult(TOOL_LABEL[m.proposal.tool],r.toolResult,{workflow:m.workflow,artifact:r.artifact,animate:nearBottom()});
          }catch(e){if(sameView(view,scope,id)){addMsg('note',e.message,m.workflow?.jobId);button.disabled=false;}}
          finally{if(sameView(view,scope,id)){confirming=false;setComposerBusy(false);}}
        };
        bubble.appendChild(button);
      } else if (m.role === 'tool') {
        try { const t=JSON.parse(m.content);addToolResult(TOOL_LABEL[t.tool]||t.tool,t.result,{workflow:m.workflow,tool:t.tool,action:t.action,artifact:m.artifact,messageId:m.parentMessageId||m.id,animate:animateNew}); } catch { /* 损坏记录 */ }
      } else if (m.role === 'user') {
        if (m.content){const bubble=userBubble(m.content,m.id,animateNew);if(m.delivery==='local')updateJob(m.id,'local');if(m.revisionProposal)attachRevisionLink(bubble,m.revisionProposal);}
        if(!m.content&&m.attachments?.length)currentTurn=newTurn(m.id);
        for (const a of m.attachments || []) addMsg('attachment', `📎 附件：${a.name}（${a.size} 字节，仅本地保存；AI 未读取）`,null,animateNew);
      }
    }
    for(const j of jobs)updateJob(j.id,j.state,connected);
    for(const e of expired) if(!shownExpired.has(e.id)) {
      shownExpired.add(e.id);
      finishWorkflow(e.id);
    }
    scrollBottom();return true;
  }catch{if(sameView(view,scope,id))$('conversationStatus').textContent='记录同步失败，请刷新重试';return false;}finally{if(sameView(view,scope,id))loadingReplies=false;}
}

function attachRevisionLink(bubble,p) {
  const row=document.createElement('div'),a=document.createElement('a');
  a.className='action-link';
  a.href='/compose.html?draftId='+encodeURIComponent(p.draftId)+'&revisionProposalId='+encodeURIComponent(p.id);
  a.textContent=p.state==='pending'?'查看并确认修订建议 →':p.state==='queued'?'查看或取消修订请求 →':'查看修订提案状态 →';
  row.appendChild(a);bubble.appendChild(row);
}
function nearBottom(){
  const m=$('messages');const remaining=m.scrollHeight-m.scrollTop-m.clientHeight;
  return !Number.isFinite(remaining)||remaining<100;
}
function scrollBottom(force=false){
  if(force||followMessages){const m=$('messages');m.scrollTop=m.scrollHeight;}
}
function newTurn(id=null) {
  $('welcome')?.remove();
  const root=document.createElement('section');root.className='chat-turn';
  const response=document.createElement('div');response.className='turn-response';
  root.appendChild(response);$('messages').appendChild(root);
  const turn={root,response,steps:null,stepCount:0,artifacts:new Set()};
  if(id)turns.set(id,turn);
  return turn;
}
function ownerTurn(id) {
  if(id){if(!turns.has(id))return newTurn(id);return turns.get(id);}
  return currentTurn||newTurn();
}
function renderAssistant(div,text){
  // Render a deliberately small Markdown subset; escape all model output first.
  // Raw HTML, images, external URLs and script are never interpreted.
  const safe=esc(text),inline=s=>s.replace(/\*\*([^*\n]+)\*\*/g,'<strong>$1</strong>').replace(/`([^`\n]+)`/g,'<code>$1</code>');
  const segments=safe.split(/(```[^]*?```)/g);
  div.innerHTML=segments.map(segment=>{
    if(segment.startsWith('```')&&segment.endsWith('```')){
      const body=segment.slice(3,-3).replace(/^[^\n]*\n/,'');
      return '<pre><code>'+body+'</code></pre>';
    }
    return segment.split('\n').map(line=>{
      const head=/^(#{1,4})\s+(.+)$/.exec(line);
      return head?'<strong class="chat-heading">'+inline(head[2])+'</strong>':inline(line);
    }).join('\n');
  }).join('');
}
// Initial history and duplicate polls never receive the arrival class.
function animateArrival(node, enabled) {
  if(!enabled || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  node.classList.add('motion-arrival');
  setTimeout(()=>node.classList.remove('motion-arrival'),300);
}
function addMsg(cls,text,id=null,animate=false) {
  const div=document.createElement('div');div.className='msg '+cls;if(cls==='assistant')renderAssistant(div,text);else div.textContent=text;
  if(cls==='user'||cls==='attachment'){
    const turn=cls==='user'?newTurn(id):ownerTurn(id);
    currentTurn=turn;
    turn.root.insertBefore(div,turn.response);
  }else ownerTurn(id).response.appendChild(div);
  animateArrival(div,animate);
  scrollBottom();return div;
}
function addStep(turn,div) {
  if(!turn.steps){
    const details=document.createElement('details');details.className='turn-steps';details.open=false;
    const summary=document.createElement('summary');details.appendChild(summary);
    const body=document.createElement('div');details.appendChild(body);turn.response.appendChild(details);
    turn.steps={details,summary,body};
  }
  turn.steps.body.appendChild(div);turn.stepCount++;
  updateStepSummary(turn);
}
function updateStepSummary(turn){
  if(!turn.steps)return;
  const children=Array.from(turn.steps.body.children);
  const failed=children.filter(c=>c.className.includes('tool-failed')).length;
  const retry=children.filter(c=>c.className.includes('tool-retry')).length;
  turn.steps.summary.textContent='执行步骤 · '+turn.stepCount+(failed?' · '+failed+' 项未成功':retry?' · 正在核对结果':'');
  if(!turn.steps.failure){
    const notice=document.createElement('div');notice.className='turn-failure';notice.hidden=true;
    turn.steps.failure=notice;turn.response.insertBefore(notice,turn.steps.details);
  }
  const reasons=children.filter(c=>c.className.includes('tool-failed')).map(c=>c.failureMessage||'本次操作未成功，请展开执行步骤查看原因。');
  turn.steps.failure.hidden=!reasons.length;
  turn.steps.failure.textContent=reasons.join('\n');
}
function showArtifact(turn,result,artifact,animate=false) {
  if(!result?.draftId||turn.artifacts.has(result.draftId))return;
  turn.artifacts.add(result.draftId);
  const card=document.createElement('div');card.className='draft-artifact';
  const label=document.createElement('div');label.className='artifact-label';label.textContent=!artifact?'历史草稿记录':artifact.status==='published'?'已发布的作业':'草稿已保存';card.appendChild(label);
  const title=document.createElement('strong');title.textContent=artifact?.title||'作业草稿';card.appendChild(title);
  if(artifact){
    const detail=document.createElement('div');detail.className='artifact-detail';
    const tiers=artifact.papers.map(p=>(p.variant==='base'?'基础卷':p.variant+' 层')+' '+p.count+' 题');
    detail.textContent=(artifact.sharedCount?'公共题 '+artifact.sharedCount+' 道 · ':'')+tiers.join(' · ');
    card.appendChild(detail);
    const total=document.createElement('div');total.className='artifact-total';total.textContent='题库共 '+artifact.itemCount+' 条';card.appendChild(total);
  }
  if(artifact?.assignmentId)appendLink(card,'/assignments.html?classId='+encodeURIComponent(currentClassId)+'&assignmentId='+encodeURIComponent(artifact.assignmentId),'查看已发布作业');else if(artifact?.status==='draft')appendLink(card,'/compose.html?draftId='+encodeURIComponent(result.draftId),'查看草稿并编辑');else if(artifact)appendLink(card,'/assignments.html?classId='+encodeURIComponent(currentClassId),'查看已发布作业');else{const unavailable=document.createElement('div');unavailable.textContent='当前草稿不可访问或不存在。';card.appendChild(unavailable);}
  turn.response.appendChild(card);animateArrival(card,animate);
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
  card.div.failureMessage=state==='final'?(card.message||'本次操作未成功，请展开执行步骤查看原因。'):'';card.details.open=false; if(card.turn)updateStepSummary(card.turn);
}
function appendLink(body,href,label) {
  const row=document.createElement('div');
  row.className='tool-link';
  const a=document.createElement('a'); a.className='action-link'; a.setAttribute('href',href); a.textContent=label+' →';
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
  const jobId=meta.workflow?.jobId;const turn=ownerTurn(jobId||meta.messageId);
  const key=jobId&&meta.tool&&meta.action?jobId+'\u0000'+meta.tool+'\u0000'+meta.action:null;
  const failed=result&&typeof result==='object'&&!!result.error;
  if(failed) {
    const summary=document.createElement('div'); body.appendChild(summary);
    const details=appendDiagnostic(body,result);
    const card={div,head,summary,details,command,turn,message:typeof result.message==='string'?result.message:''};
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
        lines.push('草稿已保存；是否发布请在草稿页查看。');
        if(Number.isSafeInteger(result.itemCount))lines.push('本次共保存 '+result.itemCount+' 条题库题目（含公共题与各层专属题）。');
      }else if('recipientCount' in result){
        lines.push('应交 '+result.recipientCount+' 人 · 已交 '+(result.submittedCount??0)+' 人');
        if(Array.isArray(result.items))lines.push('共 '+result.items.length+' 题，逐题讲评建议请在看板里查看。');
        if(Array.isArray(result.priorityReview)&&result.priorityReview.length)lines.push('优先核对 '+result.priorityReview.length+' 份（待判断或无法判断）。');
        link=['/dashboard.html?classId='+encodeURIComponent(currentClassId)+(result.assignmentId?'&assignmentId='+encodeURIComponent(result.assignmentId):''),'打开检查批改看板'];
      }else if(result.assignmentId){
        lines.push('已发布：作业 '+String(result.assignmentId).slice(0,8)+'，题目与评价版本已冻结。');
        link=['/assignments.html?classId='+encodeURIComponent(currentClassId)+'&assignmentId='+encodeURIComponent(result.assignmentId),'查看已发布作业'];
      }else if(Array.isArray(result.students)){
        lines.push('共 '+result.students.length+' 位学生，作答情况请在看板或作业页查看。');
        link=['/dashboard.html?classId='+encodeURIComponent(currentClassId)+(result.assignmentId?'&assignmentId='+encodeURIComponent(result.assignmentId):''),'打开检查批改看板'];
      }
    }
    if(lines.length){for(const text of lines){const row=document.createElement('div');row.textContent=text;body.appendChild(row);}if(link)appendLink(body,...link);}
    else appendDiagnostic(body,result,'查看工具结果详情');
  }
  div.appendChild(body);addStep(turn,div);if(!failed)showArtifact(turn,result,meta.artifact,meta.animate);scrollBottom();
  return div;
}

async function send() {
  const submittedInput=$('input').value;
  const content=submittedInput.trim();
  if(!scopeReady||!currentClassId||!content||operationBusy())return;
  const view=viewEpoch,scope=currentClassId,id=conversationId;
  if(!id)return;
  sending=true;setComposerBusy(true);
  $('sendStatus').textContent = '正在提交…';
  try {
    if(!sameView(view,scope,id))return;
    const data = await api(`/api/conversations/${id}/messages`, {
      method: 'POST', body: JSON.stringify({ content }),
    });
    if(!sameView(view,scope,id))return;
    if($('input').value===submittedInput){$('input').value='';fitComposer();}
    $('sendStatus').textContent='';
    if(data.routed==='queued'){sendEpoch++;waiting=true;}
    await syncAfterSend(view,scope,id);
  }catch(e){
    if(sameView(view,scope,id)){
      if($('input').value===submittedInput)$('input').value=submittedInput;
      $('sendStatus').textContent=`发送未确认：${e.message}。内容已保留；刷新记录核实后再重试。`;
      addMsg('note',`发送失败：${e.message}（输入已保留）`,null,nearBottom());
    }
  }finally{if(sameView(view,scope,id)){sending=false;setComposerBusy(false);}}
}
$('sendBtn').onclick = send;
function fitComposer(){
  const input=$('input');input.style.height='auto';
  if(Number.isFinite(input.scrollHeight))input.style.height=Math.min(160,Math.max(46,input.scrollHeight))+'px';
}
$('input').addEventListener('input',fitComposer);
$('input').addEventListener('compositionstart',()=>{composing=true;});
$('input').addEventListener('compositionend',()=>{composing=false;});
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !composing && e.keyCode!==229) { e.preventDefault(); send(); }
});
document.querySelectorAll('#quickChips button').forEach((b) => {
  b.onclick=()=>{if(scopeReady&&!operationBusy()){$('input').value=b.dataset.fill;fitComposer();$('input').focus();}};
});

$('attachBtn').onclick=()=>{if(scopeReady&&!operationBusy()){attachIntent={view:viewEpoch,scope:currentClassId,id:conversationId};$('attach').click();}};
$('attach').onchange=async(e)=>{
  const file=e.target.files[0],intent=attachIntent;attachIntent=null;
  if(!intent||!scopeReady||!file||operationBusy()||!sameView(intent.view,intent.scope,intent.id)){e.target.value='';return;}
  const {view,scope,id}=intent;
  attaching=true;setComposerBusy(true);
  try{
  if(file.size>8*1024*1024)throw new Error('附件不能超过 8 MiB');
  const buf=await file.arrayBuffer();if(!sameView(view,scope,id))return;
  let binary = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    await api(`/api/conversations/${id}/attachments`, {
      method:'POST',body:JSON.stringify({name:file.name,mime:file.type,contentBase64:btoa(binary)}),
    });
    if(sameView(view,scope,id))await syncAfterSend(view,scope,id);
  }catch(err){if(sameView(view,scope,id))addMsg('note',`附件上传失败：${err.message}`);}
  finally{if(sameView(view,scope,id)){e.target.value='';attaching=false;setComposerBusy(false);}}
};

boot();
