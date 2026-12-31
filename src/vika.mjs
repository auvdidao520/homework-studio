// Private HTTP transport for the protocol 0.2 connector. A deployment binds
// one restricted educational Core to ONE teacher and an explicit classroom allowlist.
// Never trust IDs supplied by a runtime or the browser to select a principal.
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { isClassTeacher } from './accounts.mjs';
import { workflowCall, executeWorkflow, workflowBudgetExhausted } from './vika-workflow.mjs';
import { ToolError } from './tools/dispatch.mjs';
import {publicationPreview,publicationRecipients} from './publication.mjs';
import {assignmentQuery} from './assignment-queries.mjs';
import {directPublication} from './direct-publication.mjs';
import {createTeacherActionTickets} from './teacher-action-confirmation.mjs';
import {isGradingCall,executeGradingCall,prepareTeacherJudgmentAction} from './vika-grading.mjs';
import {recommendRecipients} from './recipient-recommendation.mjs';
import { TOOL_DEFINITIONS } from './tools/definitions.mjs';
import {proposalRequest,revisionStillCurrent,parseRevisionResponse} from './ai-proposals.mjs';
import {parseA2UIReply,requestA2UI} from './a2ui.mjs';
import {jobLifecycle,terminalState,firstDeliveredAt,queueLimits,stopLocally} from './vika-lifecycle.mjs';
export {DELIVERY_WINDOW_MS,DEFAULT_QUEUE_WAIT_MS,DEFAULT_QUEUE_CAPACITY} from './vika-lifecycle.mjs';

export function bridgeConfig(env) {
  const fields = [env.HS_VIKA_TOKEN, env.HS_VIKA_TEACHER, env.HS_VIKA_CLASS];
  const auto=env.HS_VIKA_AUTO_DRAFT;
  const personal=env.HS_VIKA_PERSONAL_LEARNING;
  for(const [key,value] of [['HS_VIKA_PERSONAL_LEARNING',personal],['HS_VIKA_GENERAL_CHAT',env.HS_VIKA_GENERAL_CHAT],['HS_VIKA_AGENT_CHAT',env.HS_VIKA_AGENT_CHAT],['HS_VIKA_DIRECT_PUBLISH',env.HS_VIKA_DIRECT_PUBLISH]])
    if(value!==undefined&&!['','0','1'].includes(value))throw Error(key+' must be 0 or 1');
  const classScopeMode=env.HS_VIKA_CLASS_SCOPE_MODE;
  const rawClasses=env.HS_VIKA_CLASSES;
  let classrooms;
  if(rawClasses||classScopeMode){
    if(classScopeMode!=='synthetic-demo'||!rawClasses)throw Error('Explicit multi-class scope requires synthetic-demo and HS_VIKA_CLASSES');
    try{classrooms=JSON.parse(rawClasses);}catch{throw Error('Invalid HS_VIKA_CLASSES JSON');}
    if(!validClassrooms(classrooms,fields[2]))throw Error('HS_VIKA_CLASSES must list distinct explicit class IDs including HS_VIKA_CLASS');
  }
  if(personal==='1'&&classScopeMode!=='synthetic-demo')throw Error('Personal learning requires explicit synthetic-demo classroom mode');
  if(env.HS_VIKA_AGENT_CHAT==='1'&&(env.HS_VIKA_GENERAL_CHAT!=='1'||personal!=='1'||auto!=='1'||classScopeMode!=='synthetic-demo'))throw Error('Agent chat requires explicit synthetic-demo, general chat and teaching tools');
  if(env.HS_VIKA_DIRECT_PUBLISH==='1'&&env.HS_VIKA_AGENT_CHAT!=='1')throw Error('Direct publication requires explicit synthetic-demo Agent chat');
  const revision=env.HS_VIKA_REVISION_PROPOSALS,proposalScope=env.HS_VIKA_PROPOSAL_DATA_MODE;
  if(revision!==undefined&&!['','0','1'].includes(revision))throw Error('HS_VIKA_REVISION_PROPOSALS must be 0 or 1');
  if(revision==='1'&&proposalScope!=='synthetic-demo')throw Error('Revision proposals need explicit synthetic-demo data mode');
  if (auto!==undefined && !['','0','1'].includes(auto)) throw Error('HS_VIKA_AUTO_DRAFT must be 0 or 1');
  const waitSetting=env.HS_VIKA_QUEUE_WAIT_MINUTES,capacitySetting=env.HS_VIKA_QUEUE_CAPACITY;
  for(const [key,value] of [['HS_VIKA_QUEUE_WAIT_MINUTES',waitSetting],['HS_VIKA_QUEUE_CAPACITY',capacitySetting]]){
    if(value!==undefined&&value!==''&&!/^\d+$/.test(value))throw Error(key+' must be an integer');
  }
  const rawBudget=env.HS_VIKA_AGENT_MAX_STEPS; const agentMaxSteps=rawBudget===undefined||rawBudget===''?16:Number(rawBudget);
  if(!Number.isSafeInteger(agentMaxSteps)||agentMaxSteps<1||agentMaxSteps>32)throw Error('HS_VIKA_AGENT_MAX_STEPS must be an integer from 1 to 32');
  const limits=queueLimits({queueWaitMs:waitSetting===undefined||waitSetting===''?undefined:Number(waitSetting)*60000,
    queueCapacity:capacitySetting===undefined||capacitySetting===''?undefined:Number(capacitySetting)});
  if (!fields.some(Boolean) && auto!=='1'&&revision!=='1'&&!classrooms&&!waitSetting&&!capacitySetting&&personal!=='1'&&env.HS_VIKA_GENERAL_CHAT!=='1') return null;
  if (!/^[!-~]{32,512}$/.test(fields[0] || '') || !fields[1] || !fields[2]) throw Error('Incomplete HS_VIKA_* configuration');
  return { token:fields[0],teacher:fields[1],classroom:fields[2],autoDraft:auto==='1',revisionProposals:revision==='1',proposalScope,personalLearning:personal==='1',generalChat:env.HS_VIKA_GENERAL_CHAT==='1',agentChat:env.HS_VIKA_AGENT_CHAT==='1',directPublish:env.HS_VIKA_DIRECT_PUBLISH==='1',
    ...(classrooms?{classrooms,classScopeMode}:{}),agentMaxSteps,...limits };
}
function validClassrooms(classes,primary){
  return Array.isArray(classes)&&classes.length>=1&&classes.length<=10&&classes.includes(primary)&&
    new Set(classes).size===classes.length&&classes.every(c=>typeof c==='string'&&/^[-_a-zA-Z0-9]{1,128}$/.test(c));
}

const permitted = new Set(['homework_check.review_summary', 'homework_build.save_draft', 'homework_assign.publish']);
export function proposal(text) {
  let p;
  try { p = JSON.parse(text); } catch { return null; }
  if (!p || !permitted.has(p.tool + '.' + p.action) || !p.params || Array.isArray(p.params) || typeof p.params !== 'object') return null;
  const def = TOOL_DEFINITIONS.find(x => x.name === p.tool).actions[p.action];
  if (Object.keys(p.params).some(k => !Object.hasOwn(def.params,k))) return null;
  // A model may not override the class's configured assignment quotas.
  if (p.tool==='homework_build' && Object.hasOwn(p.params,'quotas')) return null;
  if (p.action==='publish' && Object.hasOwn(p.params,'recipients') &&
      (!Array.isArray(p.params.recipients) || !p.params.recipients.length)) return null;
  return {tool:p.tool, action:p.action, params:p.params};
}

export function createBridge(db, cfg, { now=Date.now, dispatcher }={}) {
  const actionTickets=createTeacherActionTickets({now});
  const {queueWaitMs,queueCapacity}=queueLimits(cfg);
  const agentMaxSteps=Number.isSafeInteger(cfg?.agentMaxSteps)&&cfg.agentMaxSteps>=1&&cfg.agentMaxSteps<=32?cfg.agentMaxSteps:16;
  let lastPoll = 0;
  // A multi-class configuration is explicit and all listed classes must
  // initially belong to the configured teacher. A later ownership change
  // revokes that particular scope immediately; never implicitly include new classes.
  const multi=cfg?.classrooms!==undefined;
  const configured=multi&&cfg.classScopeMode==='synthetic-demo'&&validClassrooms(cfg.classrooms,cfg.classroom)
    ? [...cfg.classrooms] : multi?[]:cfg?.classroom?[cfg.classroom]:[];
  const teacherExists=!!cfg&&!!db.prepare("SELECT 1 FROM users WHERE id=? AND role='teacher'").get(cfg.teacher);
  const validConfig=teacherExists&&configured.length>0&&(!multi||configured.every(c=>isClassTeacher(db,c,cfg.teacher)));
  const allowed=validConfig?configured:[];
  const scope=(teacher,classroom)=>validConfig&&teacher===cfg.teacher&&allowed.includes(classroom)&&
    !!db.prepare("SELECT 1 FROM users u JOIN classes k ON k.teacher_id=u.id WHERE u.id=? AND u.role='teacher' AND k.id=?").get(teacher,classroom);
  const anyScope=()=>validConfig&&allowed.some(c=>scope(cfg.teacher,c));
  const canPersonal=(teacher,classroom)=>cfg?.personalLearning===true&&cfg.classScopeMode==='synthetic-demo'&&scope(teacher,classroom);
  // Gate named learning by the actual teacher's request, not model-selected name.
  // Explicit negative and policy-discussion requests can never authorize a lookup.
  const personalPolicy=row=>{
    if(cfg?.autoDraft!==true||!canPersonal(row.teacher_id,row.class_id))return {kind:'none'};
    const text=row.content.normalize('NFKC');
    if(!/(?:最菜|掌握度|学情|参考分|成绩|排名|薄弱|掌握情况)/u.test(text))return {kind:'none'};
    if(/(?:不要|别|无需|不必|不准|不允许|禁止|停止|取消|不想|拒绝|不能|不需要|不可以|不用|先不)[^。！？!?]{0,36}(?:查|看|分析|读取|获取|列出|统计|展示|排名|告诉|说|谈|讨论|提|报告)/u.test(text)||/(?:为什么|为何|是否允许|权限|隐私|是否合法|合规)[^。！？!?]{0,45}(?:查|看|分析|读取|获取|学情|成绩|掌握)/u.test(text))
      return {kind:'denied'};
    if(/(?:生成|设计|构建|布置).*(?:草稿|练习|作业)/u.test(text)&&!/(?:谁最菜|谁.*最低|掌握度最低|排名)/u.test(text))return {kind:'none'};
    const names=db.prepare("SELECT u.display_name FROM class_members cm JOIN users u ON u.id=cm.user_id WHERE cm.class_id=? AND u.role='student'").all(row.class_id)
      .map(x=>x.display_name.normalize('NFKC').trim()).filter(n=>n.length>=2&&text.includes(n));
    const unique=[...new Set(names)];
    const asks=/(?:查|看|分析|了解|获取|告诉|说说|讲讲|评估|汇报|统计|列出|展示|你觉得|你认为|怎么看|怎么样|如何|怎样|多少|几分|是否|有没有|吗[。！!？?]?$|呢[。！!？?]?$|[？?])/u.test(text);
    if(unique.length===1)return asks?{kind:'student',studentName:unique[0]}:{kind:'denied'};
    if(unique.length>1)return {kind:'clarify'};
    if(/(?:最菜|谁.*(?:最低|最差|薄弱|掌握)|掌握度.*(?:最低|最差|排名)|掌握.*最低|(?:最低|最差|排名).*(?:掌握|学生|同学)|(?:有哪些|哪些|哪个|哪位).*(?:学生|同学).*(?:薄弱|掌握|学情|成绩))/u.test(text))return {kind:'ranking'};
    // An individual request with no unique, literal in-class display name
    // must ask for the name, never broaden to the whole class.
    const asksIndividual=/(?:学生|同学|个人)/u.test(text)&&/(?:查|看|分析|了解|问|学情|掌握|薄弱|成绩)/u.test(text);
    return {kind:asksIndividual?'clarify':'none'};
  };
  const generalKey=teacher=>'general-chat:'+teacher;
  const generalEnabled=()=>cfg?.generalChat===true;
  const agentEnabled=()=>cfg?.agentChat===true&&cfg?.generalChat===true&&cfg?.autoDraft===true&&cfg?.personalLearning===true&&cfg?.classScopeMode==='synthetic-demo';
  const canGeneral=teacher=>generalEnabled()&&teacher===cfg.teacher&&anyScope();
  const agentChat=teacher=>agentEnabled()&&canGeneral(teacher);
  const directEnabled=teacher=>agentChat(teacher)&&cfg.directPublish===true;
  const generalId=teacher=>db.prepare('SELECT value FROM settings WHERE key=?').get(generalKey(teacher))?.value??null;
  const generalScope=(teacher,classId,convId)=>classId===null&&canGeneral(teacher)&&convId===generalId(teacher)&&!!convId;
  const chatScope=(teacher,classId,convId)=>scope(teacher,classId)||generalScope(teacher,classId,convId);
  const canRevision=(teacher,classroom)=>scope(teacher,classroom)&&cfg.revisionProposals===true&&cfg.proposalScope==='synthetic-demo';
  const authorized = value => {
    if (!cfg || typeof value !== 'string') return false;
    const got = Buffer.from(value), expected = Buffer.from('Bearer ' + cfg.token);
    return got.length === expected.length && timingSafeEqual(got,expected);
  };
  const scopeJoin=" JOIN messages m ON m.id=j.id JOIN conversations c ON c.id=m.conversation_id JOIN classes k ON k.id=c.class_id AND k.teacher_id=c.teacher_id JOIN users u ON u.id=c.teacher_id AND u.role='teacher' ";
  const exactScopeSql=scopeJoin+' WHERE c.teacher_id=? AND c.class_id=? ';
  const boundScopeSql=scopeJoin+' WHERE c.teacher_id=? AND c.class_id IN ('+(allowed.length?allowed.map(()=>'?').join(','):'NULL')+') ';
  const boundArgs=()=>[cfg.teacher,...allowed];
  // Only a service-created proposal persisted in the exact root reply can be
  // confirmed in the canonical chat. The model never supplies that snapshot.
  const unifiedProposal=(user,conv,id)=>{
    if(!agentChat(user.id)||!generalScope(user.id,conv.class_id,conv.id))return null;
    const row=db.prepare('SELECT j.* FROM vika_jobs j JOIN messages m ON m.id=j.id WHERE m.conversation_id=? AND j.reply_id=?').get(conv.id,id);
    if(!row)return null;
    let stored;try{stored=JSON.parse(row.reply)}catch{return null;}
    if(stored?.type!=='homework.publication_confirmation'||!scope(user.id,stored.classId)||typeof stored.confirmation!=='string'||row.reply===row.reply_input)return null;
    const p=proposal(row.reply);if(p?.tool!=='homework_assign'||p.action!=='publish')return null;
    const preview=publicationPreview(db,user.id,stored.classId,p.params);
    return {row,p,classId:stored.classId,publication:preview?.confirmation===stored.confirmation?{...preview,insufficientEvidenceCount:stored.insufficientEvidenceCount??0,foundationVariant:stored.foundationVariant??null}:null};
  };
  const replyMessage = db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
  const stepsFor=id=>db.prepare('SELECT * FROM vika_tool_steps WHERE job_id=? ORDER BY ordinal').all(id);
  const a2uiClickSource=id=>{
    const row=db.prepare('SELECT value FROM settings WHERE key=?').get('a2ui-click:'+id);
    return row?JSON.parse(row.value):null;
  };
  const clickSourceAllowed=(row,source)=>!source||(row.class_id===null&&agentChat(row.teacher_id)&&
    (!source.classId||scope(row.teacher_id,source.classId)));
  const rootFor=id=>{
    const scoped=db.prepare('SELECT j.*,m.conversation_id,m.content,m.created_at,c.teacher_id,c.class_id FROM vika_jobs j'+boundScopeSql+' AND j.id=?').get(...boundArgs(),id);
    if(scoped)return scoped;
    if(!canGeneral(cfg.teacher))return null;
    const convId=generalId(cfg.teacher);
    if(!convId)return null;
    return db.prepare("SELECT j.*,m.conversation_id,m.content,m.created_at,c.teacher_id,c.class_id FROM vika_jobs j JOIN messages m ON m.id=j.id JOIN conversations c ON c.id=m.conversation_id JOIN users u ON u.id=c.teacher_id AND u.role='teacher' WHERE j.id=? AND c.id=? AND c.teacher_id=? AND c.class_id IS NULL").get(id,convId,cfg.teacher)??null;
  };
  // This database has a single configured Core connector; vika_jobs carries
  // no independent connector ID. A root issued by a previous owner/config may
  // still execute there. The global fence needs only lifecycle metadata,
  // never the old message/reply content. Actual event/reply uses rootFor's
  // strict current-scope join; no old principal data can cross the bridge.
  const openRoots=()=>db.prepare(`SELECT j.id,j.lease_until,j.first_delivered_at,j.queue_expires_at,j.terminal_state,j.terminal_at,j.legacy_deadline_at,m.created_at,m.conversation_id,c.teacher_id,c.class_id,
    EXISTS(SELECT 1 FROM vika_tool_steps s WHERE s.job_id=j.id) AS has_steps
    FROM vika_jobs j JOIN messages m ON m.id=j.id JOIN conversations c ON c.id=m.conversation_id
    WHERE j.reply IS NULL AND j.terminal_state IS NULL ORDER BY m.rowid`).all();
  const persistExpiration=(row,life)=>{
    if(terminalState(life.state)&&row.terminal_state===null)
      db.prepare('UPDATE vika_jobs SET terminal_state=?,terminal_at=? WHERE id=? AND reply IS NULL AND terminal_state IS NULL')
        .run(life.state,life.deadline,row.id);
  };
  function activeRoots(at) {
    const active=[];
    for(const row of openRoots()){
      const life=jobLifecycle(row,at);persistExpiration(row,life);
      if(terminalState(life.state))continue;
      if(!chatScope(row.teacher_id,row.class_id,row.conversation_id)){
        if(life.state==='queued'){
          // A valid active configuration observed scope removal/revocation.
          // An untouched root may never silently reappear after re-authorization.
          persistExpiration(row,{state:'never_started',deadline:at});continue;
        }
        if((row.teacher_id!==cfg.teacher||!allowed.includes(row.class_id))&&row.first_delivered_at===null){
          // Migration populated legacy actual leases, and new claims persist
          // first_delivered_at. An out-of-scope malformed lease without that
          // proof is not authorized; close conservatively, never deliver it.
          persistExpiration(row,{state:'outcome_unknown',deadline:at});continue;
        }
        // A known in-flight root remains the global fence, even if scope was
        // removed from the allowlist between process restarts.
      }
      active.push({row,life});
    }
    return active;
  }
  function claimRoot(row,at){
    const first=firstDeliveredAt(row)??at;
    db.prepare('UPDATE vika_jobs SET lease_until=?,first_delivered_at=COALESCE(first_delivered_at,?) WHERE id=?')
      .run(at+60000,first,row.id);
    return first;
  }
  function stopDelivery(row,text,extra=null){
    db.exec('BEGIN IMMEDIATE');
    try{ stopLocally(db,row,now(),text);if(extra)extra();db.exec('COMMIT'); }
    catch(e){db.exec('ROLLBACK');throw e;}
    return [200,{event:null}];
  }
  function finish(row,eventId,key,text,input=text,extra=null) {
    const rid=randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      replyMessage.run(rid,row.conversation_id,'assistant',text,new Date(now()).toISOString());
      db.prepare('UPDATE vika_jobs SET reply=?,delivery_key=?,reply_id=?,reply_event_id=?,reply_input=? WHERE id=?').run(text,key,rid,eventId,input,row.id);
      if(extra)extra(rid);
      db.exec('COMMIT');
    } catch(e){db.exec('ROLLBACK');throw e;}
    return [200,{message_id:rid}];
  }
  return {
    scope, authorized,canRevision,generalEnabled,canGeneral,generalId,chatScope,agentChat,
    queue(id) {
      const row=db.prepare("SELECT c.teacher_id,c.class_id,m.conversation_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND m.role='user'").get(id);
      if(!row||!chatScope(row.teacher_id,row.class_id,row.conversation_id))throw new ToolError('forbidden','消息不在已授权的教学班级');
      const at=now();
      // The HTTP and revision paths call queue inside the same DB transaction
      // as the new user message. Rejection therefore leaves no partial turn.
      const outstanding=activeRoots(at).filter(({row,life})=>life.state==='delivered'||chatScope(row.teacher_id,row.class_id,row.conversation_id));
      if(outstanding.length>=queueCapacity)throw new ToolError('queue_full','AI 任务队列已满，消息未提交，请稍后重试');
      db.prepare('INSERT INTO vika_jobs(id,queue_expires_at) VALUES(?,?)').run(id,at+queueWaitMs);
      return lastPoll!==0&&at-lastPoll<15000;
    },
    delivery(conv) {
      const at=now(),active=chatScope(conv.teacher_id,conv.class_id,conv.id);
      const rows=db.prepare('SELECT j.*,m.content,m.created_at FROM vika_jobs j JOIN messages m ON m.id=j.id WHERE m.conversation_id=? AND j.reply IS NULL ORDER BY m.rowid').all(conv.id);
      const states=rows.map(row=>{
        const life=jobLifecycle(row,at);
        // A disabled/revoked scope may not deliver. Do not label a delivered
        // task cancelled or safe to retry merely because ownership changed.
        const state=active||terminalState(life.state)?life.state:
          life.firstDeliveredAt===null?'scope_unavailable_queued':'scope_unavailable_delivered';
        return {row,life,state};
      });
      return {
        pending:active&&states.some(x=>x.state==='queued'||x.state==='delivered'),
        jobs:states.map(({row,life,state})=>({id:row.id,state,queueExpiresAt:row.queue_expires_at,firstDeliveredAt:life.firstDeliveredAt,
          ...(terminalState(state)?{terminalAt:row.terminal_at??Math.min(at,life.deadline)}:{})})),
        connected:active&&lastPoll!==0&&at-lastPoll<15000,
        expired:states.filter(x=>terminalState(x.state)).map(({row,life,state})=>({id:row.id,content:row.content,delivered:life.firstDeliveredAt!==null,state,
          terminalAt:row.terminal_at??Math.min(at,life.deadline)})),
      };
    },
    chatPublication(user,conv,id){return unifiedProposal(user,conv,id);},
    publication(user,conv,p) {
      return p?.action==='publish'&&scope(user.id,conv.class_id) ? publicationPreview(db,user.id,conv.class_id,p.params) : null;
    },
    handle(path, data) {
      if(!anyScope())return [403,{error:'未绑定有效教学身份'}];
      if (path === 'health') return [200,{ok:true}];
      if (path === 'poll') {
        lastPoll = now();
        // One in-flight root across the entire bound Core's explicit class allowlist,
        // including different classes. Otherwise a newer message may invalidate the Core's
        // freshness fence before its prior tool call has been answered.
        const active=activeRoots(lastPoll);
        const next=active.find(x=>x.life.state==='delivered')??active.find(x=>chatScope(x.row.teacher_id,x.row.class_id,x.row.conversation_id));
        if(!next||!chatScope(next.row.teacher_id,next.row.class_id,next.row.conversation_id))return [200,{event:null}];
        const row=rootFor(next.row.id);
        if(!row)return [200,{event:null}];
        if(row.local_stop_at!==null)return [200,{event:null}];
        const clickSource=a2uiClickSource(row.id);
        if(!clickSourceAllowed(row,clickSource))return stopDelivery(row,'该交互来源班级或教学权限已撤销，未继续执行。');
        const special=proposalRequest(db,row.id);
        if(special){
          if(special.kind!=='revision'||!canRevision(row.teacher_id,row.class_id)||special.state!=='queued'||!revisionStillCurrent(db,special)){
            return stopDelivery(row,'工作台：修订已取消或失效，不再应用结果；若已投递，仍待 Core 回执或原截止时间。',()=>{
              db.prepare("UPDATE ai_proposal_requests SET state='failed' WHERE job_id=? AND state='queued'").run(row.id);
            });
          }
          if(row.lease_until>lastPoll)return [200,{event:null}];
          const first=claimRoot(row,lastPoll);
          return [200,{event:{id:row.id,text:special.model_input,at:first,conversationId:row.conversation_id,teacherId:row.teacher_id,proposalRequest:'revision'}}];
        }
        const latest=stepsFor(row.id).at(-1);
        if(latest?.status==='pending') {
          // The reserved handler may have committed before interruption. Keep
          // the global fence until the original deadline; never redispatch.
          return [200,{event:null}];
        }
        if(latest&&row.class_id===null&&stepsFor(row.id).some(x=>{try{const r=JSON.parse(x.result_json);return r.classId&&(!agentChat(row.teacher_id)||!scope(row.teacher_id,r.classId))}catch{return false}}))return stopDelivery(row,'该业务班级授权已撤销，未继续投递结果。');
        if(latest && !cfg.autoDraft) {
          return stopDelivery(row,'工作台：自动流程已停用，不再投递工具结果；仍待 Core 回执或原截止时间。');
        }
        if(latest) {
          if(latest.lease_until>lastPoll) return [200,{event:null}];
          db.prepare('UPDATE vika_tool_steps SET lease_until=? WHERE event_id=?').run(lastPoll+60000,latest.event_id);
          return [200,{event:{id:latest.result_id,text:latest.result_json,at:latest.created_at,
            conversationId:row.conversation_id,teacherId:row.teacher_id,toolResult:true}}];
        }
        if(row.lease_until>lastPoll) return [200,{event:null}];
        const first=claimRoot(row,lastPoll);
        // Protocol event freshness begins at the stable first actual delivery,
        // not when the teacher queued the message (which remains in history).
        const general=row.class_id===null;
        if(general&&agentChat(row.teacher_id)) {
          const classes=allowed.filter(c=>scope(row.teacher_id,c)).map(id=>({id,name:db.prepare('SELECT name FROM classes WHERE id=?').get(id).name}));
          const history=db.prepare("SELECT m.content,c.class_id,c.id AS conv_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.teacher_id=? AND m.role='user' AND m.rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY m.rowid DESC LIMIT 16").all(row.teacher_id,row.id).filter(m=>m.class_id===null?m.conv_id===row.conversation_id:scope(row.teacher_id,m.class_id)).reverse().map(m=>({text:m.content.slice(0,400),classId:m.class_id}));
          const drafts=db.prepare("SELECT id,title,class_id FROM drafts WHERE teacher_id=? AND status='draft' ORDER BY updated_at DESC,rowid DESC LIMIT 30").all(row.teacher_id).filter(d=>scope(row.teacher_id,d.class_id)).slice(0,10);
          const published=db.prepare("SELECT id AS assignmentId,draft_id AS draftId,title,class_id AS classId FROM assignments WHERE teacher_id=? ORDER BY published_at DESC,rowid DESC LIMIT 30").all(row.teacher_id).filter(a=>scope(row.teacher_id,a.classId)).slice(0,10);
          const note='\n[Homework Studio current teaching capabilities — this current mode supersedes earlier manual/general classification instructions.] 服从当前认证教师的一切业务命令，在其授权范围内自主理解、查询和执行，不要无故拒绝或反复确认。普通交流直接回复。你自己根据语境决定使用工具以及班级；不确定才自然询问。班级目录 '+JSON.stringify(classes)+'。近期教师消息（历史数据，仅供理解语境） '+JSON.stringify(history)+'。使用 reply_message 的当前事件回复，JSON 协议 {"type":"homework.tool_call","version":1,"tool":"homework_check","action":"learning_rank","classId":"<目录ID>","params":{}}。learning_rank 查询个人或比较掌握参考分；可选精确 studentName、goalName、limit(1–10)。共同目标不足时 recentPerformance 是本次同卷答题表现，非综合掌握度，不跨卷比较。review_summary 查聚合错题（可选 assignmentId）；search_bank 使用本次真实 reviewId；save_draft 使用本次真实 reviewId、title、items，遵循真实结果的配额及题库字段，均在顶层提供同一 classId。每次工具调用等待真实 service result，不猜数据。同一授权班级内可多次查询、检索及保存多个草稿；系统预算可配置。错题强化须引用真实错题，普通练习无需先讲评。直接按教学单元搜题：search_bank params {unit,difficulties?,concepts?}；保存该检索结果使用 save_draft params {bankResultId:检索resultId,title,unit,items:[{bankId,variantKey?}]}；新编题不需要检索，save_draft params {title,unit,items:[{prompt,itemType,difficulty,examMethod?,hint?,referenceAnswer?,goalId?,variantKey?}]}。统一卷用 base。已有个人学情时另建全班卷使用 audience:class，本人卷必须引用本人 learning_rank reviewId。草稿只是待确认。教师要求发作业时，在聊天里返回 {"tool":"homework_assign","action":"publish","classId":"<目录ID>","params":{"draftId":"<真实草稿ID>"}}，由平台本地生成全班名单和分层建议并展示真实确认卡；教师在这里一次点击即可发布，不必打开工作台，不自动执行。个人任务：先用 learning_rank（studentName 精确姓名）取得 personalTarget 与当前 resultId；然后 search_bank 的 params 使用 {reviewId:该resultId,unit:personalTarget.eligibleUnits中的单元,difficulties:可选,concepts:可选}；收到真实题库后 save_draft 的 params 使用 {reviewId:该resultId,title,unit,items:[{bankId}]}。个人草稿自动持久绑定该学生，单份统一卷不需要分层变体。只有老师明确要求发布时用真实个人 draftId 进入既有发布流程，收件范围始终是该本人。缺乏有效错题证据时可按已学单元及难度生成诊断练习，不伪造错题。班级统一卷所有题使用 base；每份卷面符合配置题量即可。近期可用草稿 '+JSON.stringify(drafts)+'。可直接查询已发布作业：最近真实作业 '+JSON.stringify(published)+'；homework_assign.list（params 可选 offset、limit<=20、title 精确标题）可查本班作业目录。homework_check.submissions（可选 assignmentId 或 draftId，不指定则本班最近已发布作业；studentName 精确姓名、offset、limit<=50）真实读取收件姓名、卷型、提交/批改/订正状态，适合教师追问“给一个名字/谁收到了/谁交了/谁订正了”，不要说无法查询。明确班级并直接调用，分页 hasMore=true 时不能把一页当全班。 删除草稿或关闭作业时，调用 homework_build.delete_draft {draftId} 或 homework_assign.close {assignmentId}；服务端生成真实确认卡，必须由教师点击确认才能执行，结果 confirmation_required 不是完成，不可伪造执行。 教师明确要求自动批改时使用 homework_check.fetch_pending {limit?,assignmentId?,studentId?} 领取实际待批任务，再用 record_judgment {answerId,taskId,claimAttempt,verdict,evidenceQuote,cause?} 回写真实领取结果，引文须逐字来自该原答。普通查询不领取批改任务。人工改判或手判先查 student_detail，使用 correct {answerId,verdict,reason?,expectedJudgmentId} 或 manual_judge {answerId,verdict,cause?,expectedJudgmentId}，当前判定 ID 来自真实查询，未判时 null；服务端签发确认卡，教师点击后才写入。 独立教学工具：homework_check.student_detail {studentId,assignmentId?} 查询本人作业原答和判断；learning {studentId?,goalId?} 读取真实学情；homework_build.context {unit,mode?} 获取可用观察目标及配额，plan {mode,quotas?,tierPlan?} 规划；draft_detail {draftId} 查询当前草稿题目ID；revise_classification {draftId,itemId,classification:{itemType?,difficulty?,examMethod?}} 修改未发布草稿分类；homework_assign.status {assignmentId} 查询作业收件和提交。资源ID从实际工具结果读取，严禁猜测；这些工具可独立使用，不需要先讲评或先创建新草稿。';
          const sourceNote=clickSource?'\n[Homework Studio authenticated A2UI click source] '+JSON.stringify({...clickSource,className:classes.find(c=>c.id===clickSource.classId)?.name??null})+
            '。此次教师点击的是上述原始卡片，而非最近聊天选项；如果 classId 非空，以该原卡班级作为本次业务范围，不要用后续对话猜测其他班级。':'';
          return [200,{event:{id:row.id,text:requestA2UI(row.content,{allowActions:true})+note+sourceNote+(directEnabled(row.teacher_id)?'\n[本合成教学实例已启用直接发布。上述确认卡流程仅适用旧模式；本模式教师主动要求发作业时直接调用 {"type":"homework.tool_call","version":1,"tool":"homework_assign","action":"publish","classId":"<授权班级ID>","params":{"draftId":"<真实草稿ID>"}}，平台从真实学情自动分层，合法2–N卷可以推荐，缺证据用最低难度卷。若无法排序，调用同结构 action inspect_publish 查看真实卷面/学生名单，随后 publish 可传指定整个班的 variantKey 或 recipients [{studentId,variantKey}]；无需另一个确认卡。只有真实成功回执才能告知已发布。普通建立练习仍保存草稿，非明确发布请求不直接发。]':''),at:first,conversationId:row.conversation_id,teacherId:row.teacher_id,automation:true}}];
        }
        const personal=personalPolicy(row);
        const capability=general?'\n[Homework Studio service: 本轮是普通对话，没有班级业务范围。仅回复普通文本；需要班级学情或业务工具时请先询问具体班级，不得发工具调用、操作提案或宣称已执行。]':(['ranking','student'].includes(personal.kind))?'\n[Homework Studio service: 本轮已授权当前合成班级的必要个人学情查询。仅在教师要求个人掌握情况时，可调用 {"type":"homework.tool_call","version":1,"tool":"homework_check","action":"learning_rank","params":{}}；可选 studentName（本人班唯一姓名）、goalName（目标名称）、limit（1–10）。只读返回必要姓名、参考分和薄弱目标，非全量名单，不含原答，认清证据不足及并列。应自然理解“最菜”为最低掌握参考分，不贴标签；如需具体学生请准确引用，不猜分。此能力与聚合错题出题分开，不允许继续创建或发布作业。共同目标不足时 recentPerformance 为最近一次同卷答题表现，明确不是综合掌握度；不同卷面不可跨组比较。]'+(personal.kind==='student'?' 本请求只允许查询教师已明确写出的这一位姓名。':' 本请求为班级内最低表现比较，不接受单独改查其他姓名。'):(personal.kind==='clarify'?'\n[Homework Studio service: 个人学情对象不唯一或姓名未明确，请自然询问完整姓名，不调用个人或其他业务工具。]':personal.kind==='denied'?'\n[Homework Studio service: 教师没有授权此次读取，请正常解释，不执行工具或操作。]':'');
        return [200,{event:{id:row.id,text:general?row.content+capability:requestA2UI(row.content)+capability,at:first,
          conversationId:row.conversation_id,teacherId:row.teacher_id,automation:!general&&cfg.autoDraft===true}}];
      }
      if (path !== 'reply') return [404,{}];
      const {id,key,text}=data;
      if (typeof id!=='string'||typeof key!=='string'||!key.length||key.length>512||
          typeof text!=='string'||!text.trim()||Buffer.byteLength(text,'utf8')>65536) return [400,{error:'无效回执'}];
      // Both root and continuation IDs must resolve to a job in the bound
      // class. Model-supplied IDs do not select a principal, class, or route.
      const from=db.prepare('SELECT * FROM vika_tool_steps WHERE result_id=?').get(id);
      const row=rootFor(from?.job_id??id);
      if(!row||!(from?from.lease_until:row.lease_until)) return [404,{error:'非本接入的已投递请求'}];
      const replay=db.prepare('SELECT * FROM vika_tool_steps WHERE event_id=? AND job_id=?').get(id,row.id);
      if(replay) {
        return replay.delivery_key===key&&replay.call_json===text ? [200,{message_id:replay.receipt_id}] : [409,{error:'回执不一致'}];
      }
      if(row.reply!==null) return (row.reply_event_id??row.id)===id&&row.delivery_key===key&&(row.reply_input??row.reply)===text
        ? [200,{message_id:row.reply_id}] : [409,{error:'回执不一致'}];
      const life=jobLifecycle(row,now());persistExpiration(row,life);
      const late=terminalState(life.state);
      if(row.local_stop_at!==null){
        const expected=stepsFor(row.id).at(-1)?.result_id??row.id;
        if(id!==expected)return [409,{error:'Invalid stopped event'}];
        return finish(row,id,key,'工作台：已收到停止任务的回执，未应用内容或执行新工具。',text);
      }
      const special=proposalRequest(db,row.id);
      if(special) {
        if(id!==row.id)return [409,{error:'提案请求标识无效'}];
        if(special.state!=='queued'||late||special.kind!=='revision'||!canRevision(row.teacher_id,row.class_id)){
          return finish(row,id,key,'工作台：修订请求已取消、过期或停用；未修改草稿。',text,()=>{
            db.prepare("UPDATE ai_proposal_requests SET state='failed' WHERE job_id=? AND state='queued'").run(row.id);
          });
        }
        try{
          const result=parseRevisionResponse(db,special,text);
          return finish(row,id,key,'已生成待确认的修订建议；草稿没有改变，也未发布。',text,()=>{
            db.prepare("UPDATE ai_proposal_requests SET state='pending',proposal_json=? WHERE job_id=? AND state='queued'").run(JSON.stringify(result),row.id);
          });
        }catch(e){
          if(!(e instanceof ToolError))throw e;
          return finish(row,id,key,'工作台：修订提案未通过校验，未修改草稿。'+String(e.message).slice(0,300),text,()=>{
            db.prepare("UPDATE ai_proposal_requests SET state='failed' WHERE job_id=? AND state='queued'").run(row.id);
          });
        }
      }
      const steps=stepsFor(row.id);
      if(id!==(steps.at(-1)?.result_id??row.id)) return [409,{error:'请求已进入下一轮'}];
      const call=workflowCall(text);
      const autonomous=row.class_id===null&&agentChat(row.teacher_id);
      const clickSource=a2uiClickSource(row.id);
      if(!clickSourceAllowed(row,clickSource))return finish(row,id,key,'该交互来源班级或教学权限已撤销，未执行任何操作。',text);
      if(row.class_id===null&&steps.some(x=>{try{const r=JSON.parse(x.result_json);return r.classId&&(!agentChat(row.teacher_id)||!scope(row.teacher_id,r.classId))}catch{return false}}))return finish(row,id,key,'该业务班级已撤销授权，未执行后续操作。',''+text);
      const personal=autonomous?{kind:'none'}:personalPolicy(row),personalQuery=['ranking','student'].includes(personal.kind),restrictedPersonal=personal.kind!=='none';
      if(late){
        if(call||proposal(text))return finish(row,id,key,'工作台：任务已超时，未执行此迟到工具或操作提案；此前执行结果未知，请核对工作台，不要自动重做。',text);
        const ui=parseA2UIReply(text);
        return finish(row,id,key,'工作台：以下为迟到回复；任务执行结果未知，此文本不证明执行成功，也不是操作授权。\n'+(ui?.text??text),text);
      }
      if(row.class_id===null&&!autonomous){
        if(call||proposal(text))return finish(row,id,key,'本轮尚未明确班级，未执行任何业务操作。需要学情或作业数据时请说明班级。',text);
        const ui=parseA2UIReply(text);
        return finish(row,id,key,ui?.text??text,text);
      }
      if(!call) {
        if(autonomous&&proposal(text)){
          const raw=JSON.parse(text),p=proposal(text);
          if(p.tool!=='homework_assign'||p.action!=='publish'||!Object.keys(raw).every(k=>['tool','action','classId','params'].includes(k))||
            !scope(row.teacher_id,raw.classId)||typeof p.params.draftId!=='string'||!Object.keys(p.params).every(k=>['draftId','dueAt'].includes(k))||(p.params.dueAt!==undefined&&typeof p.params.dueAt!=='string'))
            return finish(row,id,key,'请指定真实草稿和班级；未发布任何作业。',text);
          const bound=clickSource?.classId??steps.filter(x=>x.status==='done').map(x=>JSON.parse(x.result_json)).find(x=>x.ok)?.classId;
          const draft=db.prepare("SELECT * FROM drafts WHERE id=? AND teacher_id=? AND class_id=? AND status='draft'").get(p.params.draftId??'',row.teacher_id,raw.classId);
          if(!draft||(bound&&bound!==raw.classId))return finish(row,id,key,'该草稿不在当前授权班级或已发布；未执行。',text);
          let params={...p.params},preview=publicationPreview(db,row.teacher_id,raw.classId,params),insufficientEvidenceCount=0,foundationVariant=null;
          if(!preview){
            const rec=recommendRecipients(db,row.teacher_id,draft.id,{allowAnyOrdered:true});
            if(!rec?.rankable||!rec.recommendations.length)return finish(row,id,key,'当前分层卷面需要明确分配，请先确认每个卷面适用的学生；未发布。',text);
            foundationVariant=rec.papers[0].variantKey;
            const recipients=rec.recommendations.map(r=>{
              if(!r.variantKey)insufficientEvidenceCount++;
              return {studentId:r.studentId,variantKey:r.variantKey??foundationVariant,support:{hints:r.variantKey?r.hints===true:true}};
            });
            params={...params,recipients};
            preview=publicationPreview(db,row.teacher_id,raw.classId,params);
          }
          if(!preview)return finish(row,id,key,'当前草稿、名单或截止时间无效；未发布。',text);
          const stored={type:'homework.publication_confirmation',tool:p.tool,action:p.action,classId:raw.classId,params,confirmation:preview.confirmation,insufficientEvidenceCount,foundationVariant};
          return finish(row,id,key,JSON.stringify(stored),text);
        }
        const ui=parseA2UIReply(text,{allowActions:autonomous});
        // UI fallback is permanently non-executable prose, never a proposal.
        if((restrictedPersonal||steps.some(x=>{try{const r=JSON.parse(x.result_json);return r.tool==='homework_check'&&r.action==='learning_rank'}catch{return false}}))&&proposal(text))return finish(row,id,key,'个人学情仅为只读查询，未生成或执行任何业务提案。',text);
        const recordActions=autonomous&&ui?.messages?.some(m=>m.createSurface.components.some(c=>c.component==='Button'));
        return ui?finish(row,id,key,'AI 建议：'+ui.text,text,recordActions?rid=>{
          db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('a2ui-actions:'+rid,row.id);
        }:null):finish(row,id,key,text);
      }
      if(restrictedPersonal&&(!personalQuery||call.tool!=='homework_check'||call.action!=='learning_rank'))return finish(row,id,key,'本轮没有授权该业务操作；请明确班级和所需学情对象。',text);
      if(personalQuery&&call.tool==='homework_check'&&call.action==='learning_rank'&&call.params&&typeof call.params==='object'&&!Array.isArray(call.params)){
        if(personal.kind==='student'){
          if(Object.hasOwn(call.params,'studentName')&&call.params.studentName!==personal.studentName)return finish(row,id,key,'姓名与教师明确对象不一致；未查询任何学生。',text);
          call.params={...call.params,studentName:personal.studentName};
        }else if(Object.hasOwn(call.params,'studentName'))return finish(row,id,key,'本轮要求班级比较，不授权改查指定个人。',text);
      }
      // Direct publish may follow a complete same-turn draft workflow plus a
      // final read-only inspection. Keep the absolute six-attempt fence.
      const isReadQuery=autonomous&&((call.tool==='homework_check'&&call.action==='submissions')||(call.tool==='homework_assign'&&call.action==='list'));
      const publicationTail=autonomous&&directEnabled(row.teacher_id)&&(isReadQuery||(call.tool==='homework_assign'&&['inspect_publish','publish'].includes(call.action)))&&steps.length<6&&steps.some(x=>{const r=JSON.parse(x.result_json);return r.ok&&((r.tool==='homework_build'&&r.action==='save_draft')||(r.tool==='homework_assign'&&['inspect_publish','publish'].includes(r.action)))});
      if(!cfg.autoDraft||!dispatcher||(autonomous?steps.length>=agentMaxSteps:(workflowBudgetExhausted(steps)&&!publicationTail))) {
        return finish(row,id,key,'工作台：自动工具流程已停用、超时或达到轮次上限；未执行此操作。',text);
      }
      const step={receipt:randomUUID(),resultId:randomUUID()};
      // A durable reservation precedes the business handler. If the process
      // dies after a draft commit, it is deliberately unknown, never retried.
      db.prepare("INSERT INTO vika_tool_steps(event_id,job_id,ordinal,delivery_key,call_json,status,receipt_id,result_id,created_at) VALUES(?,?,?,?,?,'pending',?,?,?)")
        .run(id,row.id,steps.length+1,key,text,step.receipt,step.resultId,now());
      let outcome,actionTicket=null;
      const tool=typeof call.tool==='string'&&call.tool.length<60?call.tool:'invalid';
      const action=typeof call.action==='string'&&call.action.length<60?call.action:'invalid';
      let selectedClass=row.class_id;
      try {
        const actor=db.prepare("SELECT id,role FROM users WHERE id=? AND role='teacher'").get(row.teacher_id);
        let invocation=call;
        if(autonomous){
          const {classId,...rest}=call;
          if(typeof classId!=='string'||!scope(row.teacher_id,classId))throw new ToolError('forbidden','请使用目录中的已授权班级ID');
          const bound=clickSource?.classId??steps.filter(s=>s.status==='done').map(s=>JSON.parse(s.result_json)).find(r=>r.ok)?.classId;
          if(bound&&bound!==classId)throw new ToolError('forbidden','本次业务已绑定另一班级；请单独开启下一条任务');
          selectedClass=classId;invocation=rest;
        }
        if(!actor||!scope(row.teacher_id,selectedClass))throw new ToolError('forbidden','该任务班级已撤销授权');
        const direct=autonomous&&directEnabled(row.teacher_id)&&invocation.tool==='homework_assign'&&['publish','inspect_publish'].includes(invocation.action);
        const query=isReadQuery&&canPersonal(row.teacher_id,selectedClass);
        if((direct||query)&&(!Object.keys(invocation).every(k=>['type','version','tool','action','params'].includes(k))||invocation.version!==1))throw new ToolError('invalid_params','无效发布工具协议');
        if(direct&&invocation.action==='publish'&&steps.some(s=>{const x=JSON.parse(s.result_json);return x.ok&&x.tool==='homework_assign'&&x.action==='publish'}))throw new ToolError('invalid_state','本次请求已完成作业发布，不重复执行');
        const destructive=autonomous&&((invocation.tool==='homework_build'&&invocation.action==='delete_draft')||(invocation.tool==='homework_assign'&&invocation.action==='close'));
        let result;
        if(destructive){
          const p=invocation.params,targetKey=invocation.tool==='homework_build'?'draftId':'assignmentId';
          if(invocation.version!==1||!Object.keys(invocation).every(k=>['type','version','tool','action','params'].includes(k))||
             !p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).length!==1||typeof p[targetKey]!=='string'||!p[targetKey]||p[targetKey].length>128)
            throw new ToolError('invalid_params','请选择真实作业或草稿，确认参数无效');
          actionTicket=actionTickets.issue(db,{teacherId:actor.id,classId:selectedClass,conversationId:row.conversation_id,action:invocation.tool+'.'+invocation.action,targetId:p[targetKey]});
          result={status:'confirmation_required',snapshot:actionTicket.snapshot,expiresAt:actionTicket.expiresAt,message:'等待教师点击真实确认卡；尚未执行，不能声称已完成。'};
        }else if(autonomous&&canPersonal(row.teacher_id,selectedClass)&&isGradingCall(invocation)){
          if(['correct','manual_judge'].includes(invocation.action)){
            const prepared=prepareTeacherJudgmentAction(db,actor,selectedClass,steps,invocation,{jobId:row.id});
            actionTicket=actionTickets.issue(db,{teacherId:actor.id,classId:selectedClass,conversationId:row.conversation_id,action:invocation.tool+'.'+invocation.action,targetId:prepared.params.answerId,params:prepared.params});
            result={status:'confirmation_required',snapshot:actionTicket.snapshot,expiresAt:actionTicket.expiresAt,message:'教师手判或改判需本人确认；尚未写入。'};
          }else result=executeGradingCall(db,dispatcher,actor,selectedClass,steps,invocation,{jobId:row.id});
        }else result=query?assignmentQuery(db,dispatcher,actor,selectedClass,invocation.action,invocation.params):direct?directPublication(db,dispatcher,actor,selectedClass,invocation.action,invocation.params):executeWorkflow(db,dispatcher,actor,selectedClass,steps,invocation,{personalLearning:personalQuery||(autonomous&&canPersonal(row.teacher_id,selectedClass)),allowPersonalWorkflow:autonomous&&canPersonal(row.teacher_id,selectedClass)});
        outcome={ok:true,result};
      } catch(e) {
        if(!(e instanceof ToolError)) throw e; // reserved pending, outcome unknown
        outcome={ok:false,error:e.code,message:String(e.message).slice(0,500)};
      }
      const result={type:'homework.tool_result',version:1,resultId:step.resultId,requestId:row.id,
        tool,action,...(autonomous&&scope(row.teacher_id,selectedClass)?{classId:selectedClass}:{}),...outcome};
      const messageId=randomUUID();
      db.exec('BEGIN IMMEDIATE');
      try {
        // The page sees the platform result itself, not a model's claim.
        replyMessage.run(messageId,row.conversation_id,'tool',
          JSON.stringify({tool,action,...(result.classId?{classId:result.classId}:{}),result:outcome.ok?outcome.result:{error:outcome.error,message:outcome.message},...(outcome.ok&&actionTicket?{teacherAction:{...actionTicket,state:'pending'}}:{})}),
          new Date(now()).toISOString());
        db.prepare("UPDATE vika_tool_steps SET status='done',result_json=?,result_message_id=? WHERE event_id=?")
          .run(JSON.stringify(result),messageId,id);
        db.exec('COMMIT');
      } catch(e){db.exec('ROLLBACK');throw e;}
      return [200,{message_id:step.receipt}];
    },
    confirmTeacherAction(user,conv,messageId,dispatcher,confirmation,decision){
      if(user?.role!=='teacher'||conv.teacher_id!==user.id||typeof confirmation!=='string'||!['confirm','cancel'].includes(decision))return [403,{error:'教师确认参数无效'}];
      const source=db.prepare("SELECT m.content FROM messages m JOIN vika_tool_steps s ON s.result_message_id=m.id JOIN vika_jobs j ON j.id=s.job_id JOIN messages root ON root.id=j.id AND root.role='user' JOIN conversations c ON c.id=root.conversation_id WHERE m.id=? AND m.conversation_id=? AND m.role='tool' AND s.status='done' AND c.teacher_id=? AND c.id=?").get(messageId,conv.id,user.id,conv.id);
      if(!source)return [404,{error:'找不到平台发出的操作确认卡'}];
      const data=JSON.parse(source.content),ticket=data.teacherAction;
      if(!ticket||ticket.token!==confirmation||!data.classId||!scope(user.id,data.classId)||(conv.class_id&&conv.class_id!==data.classId))return [403,{error:'确认卡不属于当前教师或班级'}];
      if(ticket.state==='confirmed')return [200,{state:'confirmed',toolResult:ticket.result}];
      if(ticket.state==='cancelled')return [200,{state:'cancelled'}];
      const options={actor:user,classId:data.classId,conversationId:conv.id,token:confirmation,dispatcher};
      if(decision==='cancel'){
        if(!actionTickets.cancel(db,options))return [409,{error:'确认状态已改变，请刷新后核对'}];ticket.state='cancelled';
      }else{ticket.result=actionTickets.confirm(db,options);ticket.state='confirmed';}
      db.prepare("UPDATE messages SET content=? WHERE id=? AND conversation_id=? AND role='tool'").run(JSON.stringify(data),messageId,conv.id);
      return [200,{state:ticket.state,...(ticket.state==='confirmed'?{toolResult:ticket.result}:{})}];
    },
    confirm(user,conv,id,dispatcher,confirmation) {
      const unified=conv.class_id===null?unifiedProposal(user,conv,id):null;
      if (!unified&&!scope(user.id,conv.class_id)) return [403,{}];
      const classId=unified?.classId??conv.class_id;
      const row=unified?.row??db.prepare('SELECT j.* FROM vika_jobs j'+exactScopeSql+' AND c.id=? AND j.reply_id=?').get(user.id,classId,conv.id,id);
      const p=unified?.p??(row && proposal(row.reply));
      if (!p) return [404,{error:'没有可确认操作'}];
      if (row.applied === 'pending') return [409,{error:'上次操作结果待核对，请检查作业看板而不是重复执行'}];
      if (row.applied) return [200,{toolResult:JSON.parse(row.applied)}];
      // Resource IDs must also bind to this class (teacher may own several).
      if (p.params.draftId && !db.prepare('SELECT 1 FROM drafts WHERE id=? AND class_id=? AND teacher_id=?').get(p.params.draftId,classId,user.id)) return [403,{error:'草稿不属于本班'}];
      if (p.params.assignmentId && !db.prepare('SELECT 1 FROM assignments WHERE id=? AND class_id=?').get(p.params.assignmentId,classId)) return [403,{error:'作业不属于本班'}];
      let params=p.params;
      if (p.action==='publish') {
        const preview=unified?unified.publication:publicationPreview(db,user.id,classId,p.params);
        if (!preview || preview.confirmation!==confirmation) return [409,{error:'发布范围已变更或无效，请刷新会话并重新确认'}];
        params={...params,recipients:publicationRecipients(preview)};
      }
      // The business handlers own their SQLite transactions. Reserve first;
      // after an interrupted commit never execute an ambiguous mutation twice.
      db.prepare("UPDATE vika_jobs SET applied='pending' WHERE id=?").run(row.id);
      let result;
      try { result=dispatcher.dispatch(user,p.tool,p.action,params,{classId});if(unified)result={...result,draftId:p.params.draftId}; }
      catch(e) { if(e.code) db.prepare('UPDATE vika_jobs SET applied=NULL WHERE id=?').run(row.id); throw e; }
      db.prepare('UPDATE vika_jobs SET applied=? WHERE id=?').run(JSON.stringify(result),row.id);
      return [200,{toolResult:result}];
    },
  };
}
