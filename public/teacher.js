// 每位教师一个时间线；真实任务仍由服务端严格绑定原班级、会话及 job。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const lastTurnByConversation=new Map();
let replyCursor=0, waiting=false, loadingReplies=false, sendEpoch=0;
const shownExpired=new Set();
let viewEpoch=0,sending=false,attaching=false,composing=false;
const statusById=new Map(),seenMessages=new Set();

const workflowErrors=new Map();
const turns=new Map();let currentTurn=null,followMessages=true;
let scopeReady=false,scopeLoading=false,confirming=false,attachIntent=null,uncertainSend=false;
let authorizedClasses=[],clarification=null,agentChat=false;
const sameView=v=>v===viewEpoch;
const operationBusy=()=>sending||attaching||confirming;
const classRecord=id=>authorizedClasses.find(c=>c.id===id);
function updateTargetOptions(classes){
  if(!Array.isArray(classes))return;
  authorizedClasses=classes;
  const allowed=new Set(classes.map(c=>c.id));
  for(const [key,turn] of turns){if(turn.classId&&!allowed.has(turn.classId)){turn.root.remove();turns.delete(key);if(currentTurn===turn)currentTurn=null;}}
  for(const [key,status] of statusById){const classId=status.getAttribute('data-class-id');if(classId&&!allowed.has(classId))statusById.delete(key);}
  for(const [conv,id] of lastTurnByConversation)if(!turns.has(id))lastTurnByConversation.delete(conv);
  if(scopeReady&&!scopeLoading)setComposerBusy(false);
}
function clearClarification(){clarification=null;$('chatClarification').hidden=true;$('chatClarification').innerHTML='';}
function showClarification(route,submittedInput,kind='message'){
  clearClarification();const active=clarification={route,submittedInput,kind};const box=$('chatClarification');
  const title=document.createElement('div');title.className='clarify-heading';title.textContent=kind==='attachment'?'确认附件所属班级':route.status==='needs_draft'?'确认具体草稿':route.status==='needs_class'?'想处理哪个班级？':'请先明确班级';box.appendChild(title);
  const copy=document.createElement('p');copy.className='clarify-copy';copy.textContent=route.message||(kind==='attachment'?'请选择附件所属班级，附件仅本地保存。':'这条消息尚未发送，请明确任务对象。');box.appendChild(copy);
  if(kind==='message'&&route.status==='needs_class'){const hint=document.createElement('p');hint.className='clarify-copy clarify-original';hint.textContent='待发送：'+submittedInput+'\n可直接回复班级名称，或在原消息里补充班级。';box.appendChild(hint);}
  const controls=document.createElement('div');controls.className='clarify-controls';box.appendChild(controls);
  if(kind==='attachment'&&route.status==='needs_class'){
    const candidates=(route.candidates?.length?route.candidates:authorizedClasses).filter(c=>classRecord(c.id));
    const sel=document.createElement('select');sel.setAttribute('id','clarifyTarget');sel.setAttribute('aria-label','确认本轮班级');sel.innerHTML='<option value="">请选择班级</option>'+candidates.map(c=>'<option value="'+esc(c.id)+'">'+esc(c.name)+'</option>').join('');
    const confirm=document.createElement('button');confirm.type='button';confirm.setAttribute('id','clarifyConfirm');confirm.textContent='确认并选择附件';confirm.disabled=true;
    sel.onchange=()=>{confirm.disabled=!sel.value||operationBusy();};
    confirm.onclick=()=>{const state=clarification,chosen=sel.value;if(state!==active||!classRecord(chosen)||operationBusy())return;
      clearClarification();
      openAttachmentPicker(chosen);
    };
    controls.appendChild(sel);controls.appendChild(confirm);
  }
  const edit=document.createElement('button');edit.type='button';edit.className='ghost small';edit.textContent=kind==='attachment'?'取消':route.status==='needs_class'?'取消待发送任务':'修改消息';edit.onclick=()=>{const old=clarification;clearClarification();if(old?.kind==='message'&&old.route.status==='needs_class'&&$('input').value===old.submittedInput){$('input').value='';fitComposer();$('sendStatus').textContent='';}$('input').focus();};controls.appendChild(edit);
  box.hidden=false;
}
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${localStorage.getItem('hs_teacher_token') || ''}`, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok){const e=new Error(data.error||'请求失败 '+res.status);e.status=res.status;e.code=data.code;e.route=data.route;throw e;}
  return data;
}

async function boot(){
  const shell=await hsInitShell('chat');
  if(!shell.loggedIn){hsRenderLogin($('gate'),boot);return;}
  $('gate').innerHTML='';$('chatView').hidden=false;
  viewEpoch++;replyCursor=0;waiting=false;loadingReplies=false;sendEpoch=0;scopeReady=false;scopeLoading=true;uncertainSend=false;agentChat=false;
  if(window.hsVikaPoll){clearTimeout(window.hsVikaPoll);window.hsVikaPoll=null;}
  seenMessages.clear();shownExpired.clear();statusById.clear();turns.clear();workflowErrors.clear();lastTurnByConversation.clear();currentTurn=null;
  $('messages').innerHTML='<div class="welcome" id="welcome"><div class="logo">分</div><h2>今天想聊点什么？</h2></div>';
  updateTargetOptions(shell.classes||[]);clearClarification();
  $('retryChatScope').onclick=()=>{if(!operationBusy())void openTimeline();};
  setComposerBusy(true);const initialLoad=openTimeline();
  try{const {commands}=await api('/api/teacher/commands');$('cmdList').innerHTML=commands.map(c=>'<option value="'+esc(c.command)+' ">'+esc(c.description)+'</option>').join('');}catch{}
  await initialLoad;
}
function setComposerBusy(busy=false){
  const disabled=busy||scopeLoading||!scopeReady||operationBusy();
  $('sendBtn').disabled=disabled||uncertainSend;$('attachBtn').disabled=disabled||!authorizedClasses.length;$('input').disabled=disabled;
  const c=$('clarifyConfirm'),sel=$('clarifyTarget');if(c&&sel){sel.disabled=disabled;c.disabled=disabled||uncertainSend||!sel.value;}
  for(const b of document.querySelectorAll('#quickChips button'))b.disabled=disabled;
}
async function openTimeline(){
  if(operationBusy())return false;const view=viewEpoch;while(sameView(view)&&loadingReplies)await new Promise(r=>setTimeout(r,25));if(!sameView(view))return false;scopeLoading=true;scopeReady=false;setComposerBusy(true);$('conversationStatus').textContent='正在同步会话…';$('retryChatScope').hidden=true;
  try{if(!await loadHistory(replyCursor>0,true))throw new Error('无法同步历史记录');if(!sameView(view))return false;scopeReady=true;if(uncertainSend){uncertainSend=false;$('sendStatus').textContent='记录已同步，请核对原消息后决定是否手动重试。';}scheduleReplies();return true;}
  catch(e){if(sameView(view)){$('conversationStatus').textContent=e.message+'，请重试';$('retryChatScope').hidden=false;}return false;}
  finally{if(sameView(view)){scopeLoading=false;setComposerBusy(false);}}
}
function userBubble(content,id=null,animate=false,meta={}) {
  const bubble=addMsg('user',content,id,animate,meta);
  if(id){const status=document.createElement('div');status.className='message-delivery';status.setAttribute('role','status');status.hidden=true;if(meta.classId)status.setAttribute('data-class-id',meta.classId);ownerTurn(id,meta).response.appendChild(status);statusById.set(id,status);}
  return bubble;
}
function updateJob(id,state,connected=true,classId=null) {
  const status=statusById.get(id);if(!status||classId&&status.getAttribute('data-class-id')&&status.getAttribute('data-class-id')!==classId)return;
  const label=state==='queued'?(connected?'排队中，尚未执行':'排队中，连接暂时离线；尚未执行'):
    state==='delivered'?(connected?'已领取，等待回复':'已领取，连接暂时离线；结果尚未确认'):
    state==='scope_unavailable_queued'?'当前接入不可用，尚未领取；恢复仍受原等待期限限制。':
    state==='scope_unavailable_delivered'?'当前接入不可用，已领取任务结果尚未确认；恢复仍受原执行期限限制。':
    state==='local'?'已本地保存，未发送 AI。':
    state==='never_started'?'等待已结束，AI 未领取；本任务明确未执行。':
    state==='outcome_unknown'||state==='expired'?'执行等待已结束，结果未知。不会自动重做；刷新可查看迟到回复。':'';
  status.setAttribute('data-state',state);
  status.setAttribute('data-connected',String(!!connected));
  status.hidden=!label;
  if(status.textContent!==label){
    status.textContent='';
    const text=document.createElement('span');text.textContent=label;status.appendChild(text);
  }
}

async function ensureConversation(classId,view=viewEpoch){
  if(!classRecord(classId)||!sameView(view))return null;
  const {conversation}=await api('/api/teacher/conversation',{method:'POST',body:JSON.stringify({classId})});
  if(!sameView(view))return null;
  if(!conversation?.id||conversation.classId!==classId)throw new Error('会话班级与本轮对象不一致');
  return conversation.id;
}
async function syncAfterSend(view){
  while(sameView(view)&&loadingReplies)await new Promise(r=>setTimeout(r,25));
  if(!sameView(view))return;
  await loadHistory(true,true);if(sameView(view))scheduleReplies();
}
// 历史回显（I-22）：用户消息与工具结果卡按落库原样重现；客户端临时气泡不落库、不回显。
function scheduleReplies() {
  if(!waiting||window.hsVikaPoll||!scopeReady)return;
  const view=viewEpoch;
  const timer=setTimeout(async()=>{
    if(window.hsVikaPoll===timer)window.hsVikaPoll=null;
    if(!sameView(view))return;
    if(!loadingReplies&&!sending&&!attaching&&!confirming&&!document.hidden)await loadHistory(true);
    if(sameView(view))scheduleReplies();
  },2000);
  window.hsVikaPoll=timer;
}
async function loadHistory(onlyReplies=false,forceFollow=false) {
  const epoch=sendEpoch,view=viewEpoch,cursor=onlyReplies?replyCursor:0;
  loadingReplies=true;
  try {
    const {messages,pending,expired=[],jobs=[],connected,classes,agentChat:directMode}=await api('/api/teacher/chat/messages?after='+cursor);
    if(!sameView(view))return false;
    if(epoch===sendEpoch) waiting=pending;
    agentChat=directMode===true;
    updateTargetOptions(classes);if(!uncertainSend||scopeLoading){$('conversationStatus').textContent='';$('retryChatScope').hidden=true;}
    followMessages=forceFollow||!onlyReplies||nearBottom();
    const animateNew=onlyReplies&&followMessages;
    for (const m of messages) {
      replyCursor=Math.max(replyCursor,m.seq);if(seenMessages.has(m.id))continue;seenMessages.add(m.id);
      const turnId=m.role==='user'?m.id:m.workflow?.jobId||m.parentMessageId||(m.conversationId?lastTurnByConversation.get(m.conversationId):null)||m.id;
      if (m.role === 'assistant') {
        if(m.workflow?.jobId){finishWorkflow(m.workflow.jobId);updateJob(m.workflow.jobId,'replied',true,m.classId);}
        if (!m.proposal||m.scope==='general'&&m.classId===null) { const bubble=addMsg('assistant',m.content,turnId,animateNew,m);turns.set(m.id,ownerTurn(turnId,m));if(m.revisionProposal&&m.classId)attachRevisionLink(bubble,m.revisionProposal);const surface=m.a2uiSource==='agent'&&window.hsRenderA2ui?.(m.a2ui,m.a2uiSource,{enabled:m.a2uiActions?.enabled===true,used:m.a2uiActions?.used,onAction:action=>sendA2uiAction(m.id,action,view)});if(surface){ownerTurn(turnId,m).response.appendChild(surface);animateArrival(surface,animateNew);}continue; }
        const action=m.proposal.action==='publish'?'发布作业':m.proposal.action==='save_draft'?'保存作业草稿':m.proposal.tool+'.'+m.proposal.action;
        const bubble=addMsg('assistant',m.applied?'已执行：'+action:'建议'+action+'，等待你的确认。',turnId,animateNew,m);turns.set(m.id,ownerTurn(turnId,m));
        if(m.proposal.action==='save_draft'){
          const info=document.createElement('div');info.textContent='草稿：'+(m.proposal.params.title||'未命名')+'；'+(m.proposal.params.items?.length??0)+' 条题库题目。';bubble.appendChild(info);
        }
        appendDiagnostic(bubble,m.proposal.params,'查看操作参数');
        if(m.applied){if(m.artifact?.draftId)showArtifact(ownerTurn(turnId,m),{draftId:m.artifact.draftId},m.artifact,animateNew);continue;}
        const button=document.createElement('button');
        if(m.proposal.action==='publish') {
          if(!m.publication||!m.classId||typeof m.publication.confirmation!=='string'||!m.publication.confirmation||!Array.isArray(m.publication.recipients)||!m.publication.recipients.length) {
            const warning=document.createElement('div');
            warning.textContent='发布范围无效，请重新提出有效操作。';
            bubble.appendChild(warning);
            continue;
          }
          const p=m.publication;
          const detail=document.createElement('div');
          const due=p.dueAt&&Number.isFinite(Date.parse(p.dueAt))?new Date(p.dueAt).toLocaleString('zh-CN'):'未设置';
          const groups=new Map();
          for(const r of p.recipients){
            const key=JSON.stringify([r.variantKey,r.itemCount]);const group=groups.get(key)||{variant:r.variantKey,itemCount:r.itemCount,count:0};
            group.count++;groups.set(key,group);
          }
          detail.textContent='草稿：'+p.draftTitle+'\n班级：'+p.className+'\n收件人：'+(p.allClass?'全班 ':'')+p.recipients.length+' 人\n卷面：'+[...groups.values()].map(g=>g.variant+' '+g.count+' 人'+(Number.isFinite(g.itemCount)?' / '+g.itemCount+' 题':'')).join('；')+'\n截止：'+due;
          if(Number.isSafeInteger(p.insufficientEvidenceCount)&&p.insufficientEvidenceCount>0)detail.textContent+='\n学情证据不足：'+p.insufficientEvidenceCount+' 人，暂分配至 '+String(p.foundationVariant??'基础卷')+'，请确认。';
          bubble.appendChild(detail);
          const roster=document.createElement('details');roster.className='publish-roster';roster.open=p.recipients.length<=6;
          const rosterSummary=document.createElement('summary');rosterSummary.textContent='核对收件名单（'+p.recipients.length+' 人）';roster.appendChild(rosterSummary);
          const rosterText=document.createElement('div');rosterText.textContent=p.recipients.map(r=>r.displayName+'（'+r.variantKey+(typeof r.support?.hints==='boolean'?'；提示'+(r.support.hints?'开启':'关闭'):'')+'）').join('、');
          roster.appendChild(rosterText);bubble.appendChild(roster);
          button.textContent='确认发布给 '+p.recipients.length+' 人';
        } else button.textContent='确认执行以上操作';
        button.onclick=async()=>{
          if(!scopeReady||operationBusy()||!sameView(view)||button.disabled)return;
          confirming=true;button.disabled=true;setComposerBusy(true);
          try {const r=await api('/api/conversations/'+m.conversationId+'/confirm/'+m.id,{method:'POST',body:JSON.stringify({confirmation:m.publication?.confirmation})});
            if(sameView(view)){if(bubble.firstChild?.nodeType===3)bubble.firstChild.nodeValue='已执行：'+action;button.textContent='已确认执行';addToolResult(TOOL_LABEL[m.proposal.tool],r.toolResult,{workflow:m.workflow,artifact:r.artifact,messageId:turnId,classId:m.classId,className:m.className,conversationId:m.conversationId,animate:nearBottom()});}
          }catch(e){if(sameView(view)){addMsg('note',e.message,turnId,false,m);button.disabled=false;}}
          finally{if(sameView(view)){confirming=false;setComposerBusy(false);}}
        };
        bubble.appendChild(button);
      } else if (m.role === 'tool') {
        try { const t=JSON.parse(m.content);if(t.teacherAction&&m.workflow?.jobId){renderTeacherAction(m,t.teacherAction,turnId,view);continue;}addToolResult(TOOL_LABEL[t.tool]||t.tool,t.result,{workflow:m.workflow,tool:t.tool,action:t.action,artifact:m.artifact,messageId:turnId,classId:m.classId,className:m.className,conversationId:m.conversationId,animate:animateNew,a2ui:m.a2ui,a2uiSource:m.a2uiSource}); } catch { /* 损坏记录 */ }
      } else if (m.role === 'user') {
        if (m.content){const bubble=userBubble(m.content,m.id,animateNew,m);if(m.delivery==='local')updateJob(m.id,'local');if(m.revisionProposal)attachRevisionLink(bubble,m.revisionProposal);}
        if(!m.content&&m.attachments?.length)currentTurn=newTurn(m.id,m);if(m.conversationId)lastTurnByConversation.set(m.conversationId,m.id);if(m.workflow?.jobId&&m.workflow.jobId!==m.id){turns.set(m.workflow.jobId,ownerTurn(m.id,m));if(statusById.has(m.id))statusById.set(m.workflow.jobId,statusById.get(m.id));}
        for (const a of m.attachments || []) addMsg('attachment', `📎 附件：${a.name}（${a.size} 字节，仅本地保存；AI 未读取）`,m.id,animateNew,m);
      }
    }
    for(const j of jobs)updateJob(j.id,j.state,connected,j.classId);
    for(const e of expired) if(!shownExpired.has(e.id)) {
      shownExpired.add(e.id);
      updateJob(e.id,e.state||'expired',connected,e.classId);finishWorkflow(e.id);
    }
    scrollBottom();return true;
  }catch{if(sameView(view)){$('conversationStatus').textContent='记录同步失败，请刷新重试';$('retryChatScope').hidden=false;}return false;}finally{if(sameView(view))loadingReplies=false;}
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
function stampTurn(turn,meta={},orphan=false){
  const general=meta.scope==='general'&&meta.classId===null;
  if((!general&&!meta.classId)||(turn.classId&&turn.classId!==meta.classId)||(turn.scope==='general'&&!general&&!agentChat))return turn;
  turn.classId=meta.classId;turn.scope=general?'general':'class';turn.conversationId=meta.conversationId||turn.conversationId;
  const name=general?(agentChat?null:'普通对话'):meta.className||classRecord(meta.classId)?.name;if(name&&!turn.badge){const badge=document.createElement('span');badge.className='chat-target-badge'+(general?' general':orphan?' orphan':'');badge.textContent=name;turn.root.insertBefore(badge,turn.response);turn.badge=badge;}return turn;
}
function newTurn(id=null,meta={}) {
  $('welcome')?.remove();
  const root=document.createElement('section');root.className='chat-turn';
  const response=document.createElement('div');response.className='turn-response';
  root.appendChild(response);$('messages').appendChild(root);
  const turn={root,response,steps:null,stepCount:0,artifacts:new Map()};stampTurn(turn,meta,meta.role!=='user');
  if(id)turns.set(id,turn);
  return turn;
}
function ownerTurn(id,meta={}) {
  if(id){const existing=turns.get(id);const key=existing?.classId&&meta.classId&&existing.classId!==meta.classId?id+'\u0000'+meta.classId:id;if(!turns.has(key))return newTurn(key,meta);return stampTurn(turns.get(key),meta,meta.role!=='user');}
  return currentTurn||newTurn(null,meta);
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
function addMsg(cls,text,id=null,animate=false,meta={}) {
  const div=document.createElement('div');div.className='msg '+cls;if(cls==='assistant')renderAssistant(div,text);else div.textContent=text;
  if(cls==='user'||cls==='attachment'){
    const turn=cls==='user'?newTurn(id,meta):ownerTurn(id,meta);
    currentTurn=turn;
    turn.root.insertBefore(div,turn.response);
  }else ownerTurn(id,meta).response.appendChild(div);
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
function showArtifact(turn,result,artifact,animate=false,publication=false) {
  const assignmentId=artifact?.assignmentId||(publication?result?.assignmentId:null);
  const draftId=artifact?.draftId||result?.draftId;
  const published=artifact?.status==='published'||publication&&!!assignmentId;
  const key=draftId||(published?assignmentId:null);
  if(!key)return;
  const prior=turn.artifacts.get(key);if(prior&&(!published||prior.published))return;
  const card=document.createElement('div');card.className='draft-artifact';
  const label=document.createElement('div');label.className='artifact-label';label.textContent=published?'已发布的作业':!artifact?'历史草稿记录':'草稿已保存';card.appendChild(label);
  const title=document.createElement('strong');title.textContent=artifact?.title||(published?'作业已发布':'作业草稿');card.appendChild(title);
  if(artifact){
    const detail=document.createElement('div');detail.className='artifact-detail';
    const tiers=artifact.papers.map(p=>(p.variant==='base'?'基础卷':p.variant+' 层')+' '+p.count+' 题');
    detail.textContent=(artifact.sharedCount?'公共题 '+artifact.sharedCount+' 道 · ':'')+tiers.join(' · ');
    card.appendChild(detail);
    const total=document.createElement('div');total.className='artifact-total';total.textContent='题库共 '+artifact.itemCount+' 条';card.appendChild(total);
  }
  if(published&&Number.isSafeInteger(result?.recipientCount)){const delivered=document.createElement('div');delivered.className='artifact-detail';delivered.textContent='已发布给 '+result.recipientCount+' 人';card.appendChild(delivered);if(result.variantCounts&&typeof result.variantCounts==='object'){const summary=Object.entries(result.variantCounts).filter(([,n])=>Number.isSafeInteger(n)&&n>=0).map(([variant,n])=>variant+' '+n+' 人');if(summary.length){const breakdown=document.createElement('div');breakdown.className='artifact-detail';breakdown.textContent=summary.join(' · ');card.appendChild(breakdown);}}}
  if(assignmentId)appendLink(card,'/assignments.html?classId='+encodeURIComponent(turn.classId||'')+'&assignmentId='+encodeURIComponent(assignmentId),'查看已发布作业');else if(artifact?.status==='draft')appendLink(card,'/compose.html?draftId='+encodeURIComponent(draftId),'查看草稿并编辑');else if(artifact)appendLink(card,'/assignments.html?classId='+encodeURIComponent(turn.classId||''),'查看已发布作业');else{const unavailable=document.createElement('div');unavailable.textContent='当前草稿不可访问或不存在。';card.appendChild(unavailable);}
  if(prior){turn.response.insertBefore(card,prior.card);prior.card.remove();}else turn.response.appendChild(card);
  turn.artifacts.set(key,{card,published});animateArrival(card,animate);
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
  const body=document.createElement('div');let visibleSurface=null;
  const jobId=meta.workflow?.jobId;const turn=ownerTurn(jobId||meta.messageId,meta);
  const key=jobId&&meta.tool&&meta.action?jobId+'\u0000'+meta.tool+'\u0000'+meta.action:null;
  const failed=result&&typeof result==='object'&&!!result.error;
  const publication=!failed&&typeof result?.assignmentId==='string'&&((meta.tool==='homework_assign'&&meta.action==='publish')||meta.artifact?.status==='published');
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
      if(publication){
        lines.push('已发布：题目与评价版本已冻结。');
        if(Number.isSafeInteger(result.recipientCount))lines.push('已分发给 '+result.recipientCount+' 人。');
        link=['/assignments.html?classId='+encodeURIComponent(turn.classId||'')+'&assignmentId='+encodeURIComponent(result.assignmentId),'查看已发布作业'];
      }else if(meta.action==='draft_detail'){lines.push('草稿：'+String(result.title??'')+' · '+(result.items?.length??0)+' 题');
      }else if(meta.action==='revise_classification'){lines.push('草稿题目分类已更新。');
      }else if(meta.action==='student_detail'){lines.push('已读取本人作业，共 '+(result.items?.length??0)+' 题；完整原答与批改结果见下方工具详情。');appendDiagnostic(body,result,'查看学生作答详情');
      }else if(result.draftId){
        lines.push(agentChat?'草稿已保存；可在此继续指示后续工作。':'草稿已保存；是否发布请在草稿页查看。');
        if(Number.isSafeInteger(result.itemCount))lines.push('本次共保存 '+result.itemCount+' 条题库题目（含公共题与各层专属题）。');
      }else if('recipientCount' in result){
        lines.push('应交 '+result.recipientCount+' 人 · 已交 '+(result.submittedCount??0)+' 人');
        if(Array.isArray(result.items))lines.push('共 '+result.items.length+' 题，逐题讲评建议请在看板里查看。');
        if(Array.isArray(result.priorityReview)&&result.priorityReview.length)lines.push('优先核对 '+result.priorityReview.length+' 份（待判断或无法判断）。');
        link=['/dashboard.html?classId='+encodeURIComponent(turn.classId||'')+(result.assignmentId?'&assignmentId='+encodeURIComponent(result.assignmentId):''),'打开检查批改看板'];
      }else if(result.assignmentId){
        lines.push('已发布：作业 '+String(result.assignmentId).slice(0,8)+'，题目与评价版本已冻结。');
        link=['/assignments.html?classId='+encodeURIComponent(turn.classId||'')+'&assignmentId='+encodeURIComponent(result.assignmentId),'查看已发布作业'];
      }else if(Array.isArray(result.students)){
        lines.push('共 '+result.students.length+' 位学生，作答情况请在看板或作业页查看。');
        link=['/dashboard.html?classId='+encodeURIComponent(turn.classId||'')+(result.assignmentId?'&assignmentId='+encodeURIComponent(result.assignmentId):''),'打开检查批改看板'];
      }
    }
    const surface=meta.a2uiSource==='tool'&&window.hsRenderA2ui?.(meta.a2ui,meta.a2uiSource);
    if(surface){visibleSurface=surface;if(link)appendLink(surface,...link);appendDiagnostic(body,result,'查看原始工具结果');}
    else if(lines.length){for(const text of lines){const row=document.createElement('div');row.textContent=text;body.appendChild(row);}if(link)appendLink(body,...link);}
    else appendDiagnostic(body,result,'查看工具结果详情');
  }
  div.appendChild(body);addStep(turn,div);if(visibleSurface){turn.response.appendChild(visibleSurface);animateArrival(visibleSurface,meta.animate);}if(!failed)showArtifact(turn,result,meta.artifact,meta.animate,publication);scrollBottom();
  return div;
}

function renderTeacherAction(m,ticket,turnId,view){
  const snapshot=ticket.snapshot;
  if(!snapshot||typeof ticket.token!=='string'||!['homework_build.delete_draft','homework_assign.close','homework_check.correct','homework_check.manual_judge'].includes(snapshot.action))return;
  const deleting=snapshot.action==='homework_build.delete_draft',grading=snapshot.action.startsWith('homework_check.'),correcting=snapshot.action==='homework_check.correct';
  const verdict=v=>({correct:'正确',wrong:'错误',partial:'部分正确',unjudgeable:'无法判断'}[v]||'未判断');
  const actionLabel=grading?(correcting?'改判':'手判'):(deleting?'删除草稿':'关闭作业');
  const card=document.createElement('section');card.className='teacher-action-card';
  const title=document.createElement('h3');title.textContent='确认'+actionLabel;
  const target=document.createElement('strong');target.className='teacher-action-target';target.textContent=grading?snapshot.studentName+' · '+snapshot.title:snapshot.title;
  const facts=document.createElement('p');facts.textContent=(snapshot.className||m.className||'')+(grading?' · '+verdict(snapshot.currentVerdict)+' → '+verdict(snapshot.proposedVerdict):deleting?' · '+snapshot.itemCount+' 道题':' · '+snapshot.submittedCount+'/'+snapshot.recipientCount+' 人已交');
  const impact=document.createElement('p');impact.textContent=grading?'题目：'+snapshot.prompt+' / 原答：'+snapshot.answerText+' / '+(correcting?'改判理由：':'判定说明：')+(snapshot.reason??snapshot.cause??''):(deleting?'删除未发布草稿及其题目，无法通过聊天撤销。':'关闭首次提交；已提交作业与现有批改记录保留。');
  const status=document.createElement('p');status.className='teacher-action-status';status.setAttribute('role','status');
  const actions=document.createElement('div');actions.className='teacher-action-buttons';const cancel=document.createElement('button'),confirm=document.createElement('button');
  cancel.type=confirm.type='button';cancel.className='secondary small';cancel.textContent='取消';confirm.className='small';confirm.textContent='确认'+actionLabel;
  const renderState=state=>{actions.hidden=state!=='pending';status.textContent=state==='confirmed'?(grading?'判定已保存':deleting?'已删除草稿':'作业已关闭'):state==='cancelled'?'已取消，未执行':state==='expired'?'确认已过期，未能核实是否执行，请检查状态后重新提出请求。':'等待教师确认，尚未执行。';};
  renderState(ticket.state==='pending'&&Number(ticket.expiresAt)<=Date.now()?'expired':ticket.state);
  const decide=async decision=>{
    if(!scopeReady||operationBusy()||!sameView(view)||confirm.disabled)return;
    confirming=true;confirm.disabled=cancel.disabled=true;setComposerBusy(true);
    try{const result=await api('/api/conversations/'+encodeURIComponent(m.conversationId)+'/teacher-action/'+encodeURIComponent(m.id),{method:'POST',body:JSON.stringify({confirmation:ticket.token,decision})});if(sameView(view))renderState(result.state);}
    catch(e){if(sameView(view)){status.textContent='未能确认结果：'+e.message;confirm.disabled=cancel.disabled=false;}}
    finally{if(sameView(view)){confirming=false;setComposerBusy(false);}}
  };
  cancel.onclick=()=>decide('cancel');confirm.onclick=()=>decide('confirm');
  actions.append(cancel,confirm);card.append(title,target,facts,impact,status,actions);
  ownerTurn(turnId,m).response.appendChild(card);scrollBottom();
}

function barePublish(content){if(/^\/assign\s+publish(?:\s|$)/iu.test(content.trim()))return true;return /^(?:(?:确认|直接)?发布(?:吧|了|这份草稿|这个作业|这份作业)?|发下去|发出去|布置吧)[。！!，,\s]*$/u.test(content.normalize('NFKC').trim());}
// Only a standalone class-name answer may complete an unsent task. A full
// new instruction always goes through the server independently.
function isClassOnlyAnswer(content){
  const clean=content.normalize('NFKC').trim().replace(/^(?:是|给|选)\s*/u,'').replace(/(?:吧|就行)?[。！!？?\s]*$/u,'').replace(/\s+/gu,'');
  return /^(?:第)?[0-9零〇一二两三四五六七八九十]+班$/u.test(clean)||
    authorizedClasses.some(c=>c.name.normalize('NFKC').replace(/\s+/gu,'')===clean)||
    // A short opaque class name may be unknown. Let the server reject it
    // without dropping the pending task; ordinary sentences remain new messages.
    (/^[\p{L}\p{N}_-]{1,20}班$/u.test(clean)&&!/(?:我|你|他|她|想|要|请|帮|查|看|找|一个|这个|那个|哪个|什么|所有|每个|全班|有班|没有|处理|生成|作业|练习|上课|和|与|以及|还是)/u.test(clean));
}
// The renderer supplies only persisted IDs. The service verifies that exact
// message, surface and visible button, and admits the original teacher text.
async function sendA2uiAction(messageId,action,view){
  if(!sameView(view)||!scopeReady||uncertainSend||operationBusy())return {retry:true};
  sending=true;setComposerBusy(true);$('sendStatus').textContent='正在发送操作…';
  try{
    const data=await api('/api/teacher/chat/a2ui-action',{method:'POST',body:JSON.stringify({messageId,surfaceId:action.surfaceId,componentId:action.componentId})});
    if(!sameView(view))return {uncertain:true};
    if(!data.ok||!data.messageId)throw new Error('操作未确认');
    if(data.routed==='queued'){sendEpoch++;waiting=true;}
    $('sendStatus').textContent='';await syncAfterSend(view);
    return {ok:true};
  }catch(e){
    if(!sameView(view))return {uncertain:true};
    const uncertain=!e.status||e.status>=500;
    if(uncertain){uncertainSend=true;$('conversationStatus').textContent='操作结果待核实';$('retryChatScope').hidden=false;}
    $('sendStatus').textContent=uncertain?'操作结果待核实，请先刷新记录。':'操作未提交：'+e.message;
    return uncertain?{uncertain:true}:{retry:e.code==='queue_full'||e.status===429};
  }finally{if(sameView(view)){sending=false;setComposerBusy(false);}}
}
async function send(){
  let submittedInput=$('input').value,content=submittedInput.trim();
  if(!scopeReady||!content||operationBusy()||uncertainSend)return;
  const direct=agentChat;
  if(!direct&&barePublish(content)){showClarification({status:'needs_draft',message:'请在具体草稿卡片中查看并确认发布，不能仅凭这一句选择最近草稿。消息尚未发送。'},submittedInput);$('sendStatus').textContent='发布对象尚未确认';return;}
  const view=viewEpoch,previous=clarification;
  const canComplete=!direct&&previous?.kind==='message'&&previous.route.status==='needs_class'&&submittedInput!==previous.submittedInput&&isClassOnlyAnswer(content);
  let target=null,dispatched=false;clearClarification();sending=true;setComposerBusy(true);$('sendStatus').textContent='正在提交…';
  try{
    if(direct){
      // The runtime interprets the original utterance. A browser must not
      // guess a classroom or distinguish business from ordinary conversation.
      content=submittedInput;
    }else{
    const route=await api('/api/teacher/chat/resolve',{method:'POST',body:JSON.stringify({content})});
    if(!sameView(view))return;
    updateTargetOptions(route.classes);
    if(canComplete){
      if(route.status!=='resolved'||!route.classId||route.inferred){
        $('input').value=previous.submittedInput;fitComposer();
        showClarification({...previous.route,message:route.message||'请给出一个明确班级。'},previous.submittedInput);
        $('sendStatus').textContent='原任务尚未发送';return;
      }
      // Keep the exact original request; the server revalidates the explicit
      // class against it before admitting any write. Never concatenate names.
      target=route.classId;submittedInput=previous.submittedInput;content=submittedInput.trim();
      $('input').value=submittedInput;fitComposer();
    }else if(route.status==='resolved'&&route.classId){target=route.classId;}
    else if(route.status==='general'&&route.classId===null){target=null;}
    else{
      $('sendStatus').textContent='消息尚未发送';
      showClarification(route.message?.includes('草稿卡片')?{...route,status:'needs_draft'}:route,submittedInput);
      return;
    }
    if(target&&!classRecord(target))throw new Error('班级不可用，请重新确认');
    }
    dispatched=true;
    const data=await api('/api/teacher/chat/messages',{method:'POST',body:JSON.stringify({classId:target,content})});
    if(!sameView(view))return;
    if($('input').value===submittedInput){$('input').value='';fitComposer();}
    $('sendStatus').textContent='';
    if(data.routed==='queued'){sendEpoch++;waiting=true;}
    await syncAfterSend(view);
  }catch(e){
    if(!sameView(view))return;
    if(direct&&e.status&&e.status<500&&e.code!=='queue_full')$('sendStatus').textContent='消息未提交：'+e.message+'。内容已保留。';
    else if(e.code==='publication_requires_confirmation'||e.code==='draft_required'||e.code==='publication_target_required'||e.code==='confirmation_required'){showClarification({status:'needs_draft',message:e.message},submittedInput);$('sendStatus').textContent='发布对象尚未确认';}
    else if(e.code==='queue_full')$('sendStatus').textContent='AI 任务队列已满，消息未提交。内容已保留，请稍后重试。';
    else if(e.route){updateTargetOptions(e.route.classes);showClarification({...e.route,message:e.message||e.route.message},submittedInput);$('sendStatus').textContent='消息尚未发送';}
    else{if(dispatched&&(!e.status||e.status>=500)){uncertainSend=true;$('conversationStatus').textContent='发送结果待核实';$('retryChatScope').hidden=false;}$('sendStatus').textContent='发送未确认：'+e.message+'。内容已保留；请先刷新记录核实，再决定是否重试。';}
  }finally{if(sameView(view)){sending=false;setComposerBusy(false);if(!$('input').disabled)$('input').focus();}}
}
$('sendBtn').onclick = ()=>send();
function fitComposer(){
  const input=$('input');input.style.height='auto';
  if(Number.isFinite(input.scrollHeight))input.style.height=Math.min(160,Math.max(46,input.scrollHeight))+'px';
}
$('input').addEventListener('input',()=>{fitComposer();if(clarification?.kind==='message'&&clarification.route.status!=='needs_class')clearClarification();});
$('input').addEventListener('compositionstart',()=>{composing=true;});
$('input').addEventListener('compositionend',()=>{composing=false;});
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !composing && e.keyCode!==229) { e.preventDefault(); send(); }
});
document.querySelectorAll('#quickChips button').forEach((b) => {
  b.onclick=()=>{if(scopeReady&&!operationBusy()){clearClarification();$('input').value=b.dataset.fill;fitComposer();$('input').focus();}};
});

function openAttachmentPicker(classId){if(scopeReady&&!operationBusy()&&classRecord(classId)){attachIntent={view:viewEpoch,classId};$('attach').click();}}
$('attachBtn').onclick=()=>{if(!scopeReady||operationBusy()||!authorizedClasses.length)return;showClarification({status:'needs_class',candidates:authorizedClasses,message:'请选择附件所属班级，附件仅本地保存，AI 不会读取。'},$('input').value,'attachment');};
$('attach').onchange=async(e)=>{
  const file=e.target.files[0],intent=attachIntent;attachIntent=null;
  if(!intent||!scopeReady||!file||operationBusy()||!sameView(intent.view)||!classRecord(intent.classId)){e.target.value='';return;}
  const {view,classId}=intent;attaching=true;setComposerBusy(true);
  try{
    if(file.size>8*1024*1024)throw new Error('附件不能超过 8 MiB');
    const buf=await file.arrayBuffer();if(!sameView(view))return;
    let binary='';const bytes=new Uint8Array(buf);for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    const id=await ensureConversation(classId,view);if(!id||!sameView(view))return;
    await api('/api/conversations/'+id+'/attachments',{method:'POST',body:JSON.stringify({name:file.name,mime:file.type,contentBase64:btoa(binary)})});
    if(sameView(view))await syncAfterSend(view);
  }catch(err){if(sameView(view))$('sendStatus').textContent='附件上传失败：'+err.message;}
  finally{if(sameView(view)){e.target.value='';attaching=false;setComposerBusy(false);}}
};

boot();
