import {parseA2UIReply,toolA2UI} from './a2ui.mjs';
// 平台唯一服务端（I-12 起）：node:http，无框架。
// 本 Issue 落地学生端 API 与页面；教师会话页在 I-13 扩展同一服务。
import { bridgeConfig, createBridge, proposal } from './vika.mjs';
import {resolveChatRoute,isDirectChatPublication,CHAT_PUBLICATION_CONFIRMATION} from './chat-routing.mjs';
import {createRevisionRequest,revisionProposalView,confirmRevisionProposal,discardRevisionProposal} from './ai-proposals.mjs';
import {publicationPreview,publicationRecipients,guiPublicationParams,createPublicationTickets} from './publication.mjs';
import {recommendRecipients} from './recipient-recommendation.mjs';
import {publishableVariants} from './variants.mjs';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as A from './accounts.mjs';
import {loadTeacherAccountAdminIds,createTeacherAccountAdminCapability} from './account-admin.mjs';
import * as C from './criteria.mjs';
import { getQuotaState, setQuotas, QuotaValidationError, LOGIN_THROTTLE } from './config.mjs';
import { createLoginThrottle } from './login-throttle.mjs';
import { getStudentPaper, submitAnswers, setRevisionOpen,lookupSubmissionReceipt } from './submissions.mjs';
import { listNotifications, markNotificationsRead } from './notifications.mjs';
import { assignmentExpired } from './assign.mjs';
import { listQuestionBank, createQuestion, updateQuestion, deleteQuestion } from './question-bank.mjs';
import { getEffectiveJudgment } from './grading.mjs';
import { buildScoreCsv } from './score-export.mjs';
import { ToolError, createDispatcher } from './tools/dispatch.mjs';
import { buildHandlers, reviseDraftContent } from './build.mjs';
import { assignHandlers } from './assign.mjs';
import { gradingHandlers } from './grading.mjs';
import { checkHandlers } from './check.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';

const PUBLIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

// Limits count encoded request bytes, not UTF-16 characters. Large legitimate
// papers and 8 MiB binary attachments have explicit larger allowances.
const MiB = 1024 * 1024;
class RequestError extends Error {
  constructor(status, message, { close = false, code } = {}) {
    super(message);
    this.status = status;
    this.close = close;
    this.code = code;
  }
}
async function readJson(req, limit = MiB, invalidMessage = '请求 JSON 格式无效') {
  const tooLarge = () => new RequestError(413, '请求内容过大', { close: true, code: 'invalid_params' });
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > limit) throw tooLarge();
  const chunks = []; let size = 0;
  // Returning from the ordinary async iterator destroys the socket, making
  // the intended 413 unreachable. Close after the bounded error response.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new RequestError(400, invalidMessage); }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new RequestError(400, invalidMessage);
  return body;
}

function authUser(db, req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? '');
  return m ? A.authenticate(db, m[1]) : null;
}

async function readActorJson(db, req, actor, limit, invalidMessage) {
  const body = await readJson(req, limit, invalidMessage);
  // The socket may spend seconds uploading. Reauthenticate the same token
  // after that wait, before any resource reads or synchronous writes.
  const current = authUser(db, req);
  if (!current) throw new RequestError(401, '未登录');
  if (current.id !== actor.id || current.role !== actor.role)
    throw new RequestError(403, '登录身份已变更');
  Object.assign(actor, current);
  return body;
}

function teacherJsonLimit(path, method) {
  if (/^\/api\/conversations\/[\w-]+\/attachments$/.test(path)) return 12 * MiB;
  if (path === '/api/teacher/drafts' || (method === 'PUT' && /^\/api\/teacher\/drafts\/[\w-]+$/.test(path))) return 8 * MiB;
  if (/\/students\/import$/.test(path) || /\/(preview-publish|publish-confirmed)$/.test(path)) return 2 * MiB;
  if (/\/revision-request$/.test(path)) return 16 * 1024;
  if (/^\/api\/teacher\/revision-proposals\/[\w-]+\/confirm$/.test(path) || path === '/api/teacher/conversation') return 4096;
  if (path === '/api/teacher/chat/a2ui-action') return 4096;
  if (path === '/api/teacher/chat/resolve' || path === '/api/teacher/chat/messages') return 32768;
  return MiB;
}

function studentAssignments(db, studentId) {
  return db.prepare(
    `SELECT a.id, a.title, a.unit, a.status, a.published_at, a.due_at, a.revision_open, r.variant_key
     FROM assignment_recipients r JOIN assignments a ON a.id = r.assignment_id
     WHERE r.student_id = ? ORDER BY a.published_at DESC`,
  ).all(studentId).map((a) => {
    const initial = db.prepare(
      "SELECT id FROM submissions WHERE assignment_id = ? AND student_id = ? AND kind = 'initial' LIMIT 1",
    ).get(a.id, studentId);
    return { ...a, revision_open: !!a.revision_open, submitted: !!initial, dueAt: a.due_at ?? null, expired: assignmentExpired(a) };
  });
}

function studentAssignmentDetail(db, studentId, assignmentId) {
  const { recipient, items } = getStudentPaper(db, studentId, assignmentId);
  const assignment = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId);
  const subs = db.prepare(
    'SELECT * FROM submissions WHERE assignment_id = ? AND student_id = ? ORDER BY received_at,rowid',
  ).all(assignmentId, studentId);
  const rounds = subs.map((sub) => ({
    kind: sub.kind, receivedAt: sub.received_at, hintSeen: !!sub.hint_seen,
    answers: items.map((item) => {
      const ans = db.prepare('SELECT * FROM answers WHERE submission_id = ? AND assignment_item_id = ?')
        .get(sub.id, item.id);
      if (!ans) return { itemId: item.id, text: null, judgment: null };
      const j = getEffectiveJudgment(db, ans.id);
      return {
        itemId: item.id, text: ans.text,
        judgment: j ? { verdict: j.verdict, cause: j.cause, source: j.source } : null,
      };
    }),
  }));
  const support=JSON.parse(recipient.support);
  return {
    studentId,
    assignment: {
      id: assignment.id, title: assignment.title, unit: assignment.unit,
      status: assignment.status, revisionOpen: !!assignment.revision_open,
      dueAt: assignment.due_at ?? null, expired: assignmentExpired(assignment),
    },
    variantKey: recipient.variant_key,
    support,
    items: items.map((i,index) => ({
      id: i.id, ordinal:i.ordinal,paperOrdinal:index+1,prompt: i.prompt,
      itemType: i.item_type, difficulty: i.difficulty, hint: support?.hints===false?'':(i.hint ?? ''),
    })),
    rounds,
  };
}

export const SLASH_COMMANDS = [
  { command: '/check', tool: 'homework_check', description: '检查批改：/check [作业id] | /check submissions <作业id> | /check learning <学生id>' },
  { command: '/build', tool: 'homework_build', description: '构建分层作业：/build context <单元> | /build plan <by_goal|reinforcement|comprehensive>' },
  { command: '/assign', tool: 'homework_assign', description: '分发作业：/assign publish <草稿id> | /assign status <作业id> | /assign close <作业id>' },
];

// 斜杠命令是确定性入口：解析成 (工具, 动作, 参数)，与自然语言经 Vika
// 判断后调用的是同一批工具、同一分发路径，结果一致。
export function parseSlashCommand(content) {
  const parts = String(content).trim().split(/\s+/);
  const [cmd, sub, arg] = parts;
  switch (cmd) {
    case '/check':
      if (sub === 'submissions') return { tool: 'homework_check', action: 'submissions', params: { assignmentId: arg } };
      if (sub === 'learning') return { tool: 'homework_check', action: 'learning', params: { studentId: arg } };
      return { tool: 'homework_check', action: 'review_summary', params: sub ? { assignmentId: sub } : {} };
    case '/build':
      if (sub === 'context') return { tool: 'homework_build', action: 'context', params: { unit: arg ?? '', mode: 'by_goal' } };
      if (sub === 'plan') return { tool: 'homework_build', action: 'plan', params: { mode: arg ?? 'by_goal' } };
      throw new ToolError('invalid_params', '/build 用法：/build context <单元> | /build plan <方式>');
    case '/assign':
      if (sub === 'publish') return { tool: 'homework_assign', action: 'publish', params: { draftId: arg } };
      if (sub === 'status') return { tool: 'homework_assign', action: 'status', params: { assignmentId: arg } };
      if (sub === 'close') return { tool: 'homework_assign', action: 'close', params: { assignmentId: arg } };
      throw new ToolError('invalid_params', '/assign 用法：/assign publish <草稿id> | status | close');
    default:
      throw new ToolError('invalid_params', `未知命令 ${cmd}，可用：/check /build /assign`);
  }
}

function draftArtifact(db,user,conv,result){
  if(!result||typeof result.draftId!=='string'||!conv.class_id)return undefined;
  const draft=db.prepare('SELECT id,title,status,quotas FROM drafts WHERE id=? AND teacher_id=? AND class_id=?').get(result.draftId,user.id,conv.class_id);
  if(!draft)return undefined;
  const rows=db.prepare('SELECT variant_key FROM draft_items WHERE draft_id=?').all(draft.id);
  const assignmentId=db.prepare('SELECT id FROM assignments WHERE draft_id=? AND teacher_id=? AND class_id=?').get(draft.id,user.id,conv.class_id)?.id;
  return {draftId:draft.id,assignmentId,title:draft.title,status:draft.status,itemCount:rows.length,sharedCount:rows.filter(r=>r.variant_key==='base').length,papers:publishableVariants(rows,JSON.parse(draft.quotas))};
}
function storedArtifact(db,user,conv,m){
  try{return draftArtifact(db,user,conv,m.role==='tool'?JSON.parse(m.content).result:m.applied&&m.applied!=='pending'?JSON.parse(m.applied):null);}
  catch{return undefined;}
}
function ownedChatConversations(db,teacherId){
  return db.prepare(`SELECT c.* FROM conversations c WHERE c.teacher_id=? AND (EXISTS(
    SELECT 1 FROM classes k WHERE k.id=c.class_id AND k.teacher_id=c.teacher_id) OR (c.class_id IS NULL AND c.id=(SELECT value FROM settings WHERE key=?))) ORDER BY c.created_at,c.rowid`).all(teacherId,`general-chat:${teacherId}`);
}
function chatClasses(db,bridge,teacherId){
  return A.listTeacherClasses(db,teacherId).map(c=>({id:c.id,name:c.name,aiAvailable:bridge.scope(teacherId,c.id)}));
}
function a2uiActionId(teacherId,messageId,surfaceId,componentId){
  return 'a2ui-'+createHash('sha256').update(JSON.stringify([teacherId,messageId,surfaceId,componentId])).digest('hex').slice(0,32);
}
function a2uiButtons(messages){
  return (messages??[]).flatMap(m=>m.createSurface.components.filter(c=>c.component==='Button')
    .map(c=>({surfaceId:m.createSurface.surfaceId,componentId:c.id,content:c.action.content})));
}
function a2uiActionEligible(db,bridge,user,conv,jobId,messageId){
  if(!jobId||conv.class_id!==null||conv.id!==bridge.generalId(user.id)||!bridge.agentChat(user.id)||db.prepare('SELECT value FROM settings WHERE key=?').get('a2ui-actions:'+messageId)?.value!==jobId)return false;
  // Old results must remain inside the currently authorized class directory.
  return db.prepare("SELECT result_json FROM vika_tool_steps WHERE job_id=? AND status='done'").all(jobId).every(row=>{
    const r=JSON.parse(row.result_json);
    return !r.classId||bridge.scope(user.id,r.classId);
  });
}
function a2uiActionState(db,bridge,user,conv,m,recordedUI){
  const buttons=a2uiButtons(recordedUI);
  if(!buttons.length)return undefined;
  const enabled=a2uiActionEligible(db,bridge,user,conv,m.reply_job_id,m.id);
  const used=buttons.flatMap(b=>{
    const messageId=a2uiActionId(user.id,m.id,b.surfaceId,b.componentId);
    return db.prepare("SELECT 1 FROM messages m JOIN vika_jobs j ON j.id=m.id WHERE m.id=? AND m.conversation_id=? AND m.role='user'").get(messageId,conv.id)
      ?[{surfaceId:b.surfaceId,componentId:b.componentId,messageId}]:[];
  });
  return {enabled,used};
}
function readChatHistory(db,bridge,user,conversations,cursor,{repliesOnly=false,single=false,classId=null,allOwned=false}={}){
  const convById=new Map(conversations.map(c=>[c.id,c]));
  const classNames=new Map(A.listTeacherClasses(db,user.id).map(c=>[c.id,c.name]));
  const where=single?'m.conversation_id=?':allOwned?
    'm.conversation_id IN (SELECT c.id FROM conversations c WHERE c.teacher_id=? AND (EXISTS(SELECT 1 FROM classes k WHERE k.id=c.class_id AND k.teacher_id=c.teacher_id) OR (c.class_id IS NULL AND c.id=(SELECT value FROM settings WHERE key=?))))':
    'm.conversation_id IN (SELECT id FROM conversations WHERE teacher_id=? AND class_id IS ?)';
  const args=single?[conversations[0].id,cursor]:allOwned?[user.id,`general-chat:${user.id}`,cursor]:[user.id,classId,cursor];
  const rows=db.prepare(`SELECT m.*,m.rowid AS seq,j.applied,j.id AS reply_job_id,j.reply_input AS reply_input,
      s.job_id AS tool_job_id,s.ordinal AS tool_ordinal,w.reply_id AS tool_job_reply_id,root.id AS root_job_id,
      CASE WHEN m.role='tool' AND s.job_id IS NULL THEN
        (SELECT CASE WHEN trim(prev.content) LIKE '/%' THEN prev.id ELSE NULL END FROM messages prev
         WHERE prev.conversation_id=m.conversation_id AND prev.role='user' AND prev.rowid<m.rowid ORDER BY prev.rowid DESC LIMIT 1)
      ELSE NULL END AS local_parent_id
    FROM messages m LEFT JOIN vika_jobs j ON j.reply_id=m.id
    LEFT JOIN vika_tool_steps s ON s.result_message_id=m.id
    LEFT JOIN vika_jobs w ON w.id=s.job_id
    LEFT JOIN vika_jobs root ON root.id=m.id
    WHERE ${where} AND m.rowid>? ${repliesOnly ? "AND (m.role='assistant' OR s.result_message_id IS NOT NULL)" : ''}
    ORDER BY m.rowid`).all(...args);
  const delivery=conversations.map(c=>{
    const d=bridge.delivery(c),scope={classId:c.class_id??null,className:classNames.get(c.class_id)??null,scope:c.class_id===null?'general':'class',conversationId:c.id};
    return {...d,jobs:d.jobs.map(j=>({...j,...scope})),expired:d.expired.map(j=>({...j,...scope}))};
  });
  const messages=rows.filter(m=>convById.has(m.conversation_id)).map(m=>{
    const conv=convById.get(m.conversation_id);
    if(!conv.class_id&&(m.reply_job_id||m.tool_job_id)){const bound=db.prepare("SELECT result_json FROM vika_tool_steps WHERE job_id=? AND status='done' ORDER BY ordinal").all(m.reply_job_id||m.tool_job_id).map(x=>JSON.parse(x.result_json)).find(x=>x.ok&&x.classId)?.classId;if(bound&&!bridge.scope(user.id,bound))return null;}
    const unified=m.role==='assistant'&&conv.class_id===null?bridge.chatPublication(user,conv,m.id):null;
    let effectiveConv=unified?{...conv,class_id:unified.classId}:conv;
    if(!conv.class_id&&m.role==='tool'&&m.tool_job_id){try{const classId=JSON.parse(m.content).classId;if(classId&&bridge.scope(user.id,classId))effectiveConv={...conv,class_id:classId};else if(classId)return null;}catch{}}
    const special=(m.root_job_id||m.reply_job_id)?revisionProposalView(db,user,m.root_job_id||m.reply_job_id):null;
    const agentUI=m.role==='assistant'&&m.reply_job_id&&!special&&m.reply_input?parseA2UIReply(m.reply_input,{allowActions:conv.class_id===null&&conv.id===bridge.generalId(user.id)&&db.prepare('SELECT value FROM settings WHERE key=?').get('a2ui-actions:'+m.id)?.value===m.reply_job_id}):null;
    const toolUI=m.role==='tool'&&m.tool_job_id?toolA2UI(m.content):null;
    const recordedUI=agentUI?.messages&&m.content==='AI 建议：'+agentUI.text?agentUI.messages:null;
    const a2ui=recordedUI??toolUI;
    const a2uiActions=recordedUI?a2uiActionState(db,bridge,user,conv,m,recordedUI):undefined;
    return {
      id:m.id,conversationId:m.conversation_id,classId:effectiveConv.class_id??null,className:classNames.get(effectiveConv.class_id)??null,scope:effectiveConv.class_id===null?'general':'class',seq:m.seq,role:m.role,content:m.content,
      ...(a2ui?{a2ui,a2uiSource:recordedUI?'agent':'tool'}:{}),
      ...(a2uiActions?{a2uiActions}:{}),
      artifact:storedArtifact(db,user,effectiveConv,m),attachments:JSON.parse(m.attachments||'[]'),createdAt:m.created_at,
      ...(m.local_parent_id?{parentMessageId:m.local_parent_id}:{}),
      ...(m.role==='user'&&!m.root_job_id&&m.content.trim()&&!m.content.trim().startsWith('/')?{delivery:'local'}:{}),
      ...(m.tool_job_id?{workflow:{jobId:m.tool_job_id,ordinal:m.tool_ordinal,completed:!!m.tool_job_reply_id}}:
        m.reply_job_id?{workflow:{jobId:m.reply_job_id,completed:true}}:{}),
      ...(m.role==='assistant'?{proposal:unified?.p??(conv.class_id===null?null:proposal(m.content)),publication:unified?.publication??(conv.class_id===null?null:bridge.publication(user,conv,proposal(m.content))),applied:!!m.applied&&m.applied!=='pending'}:{}),
      ...(special?{revisionProposal:{id:special.id,draftId:special.draftId,state:special.state}}:{})
    };
  }).filter(Boolean);
  return {pending:delivery.some(d=>d.pending),connected:delivery.some(d=>d.connected),jobs:delivery.flatMap(d=>d.jobs),expired:delivery.flatMap(d=>d.expired),messages,
    ...(allOwned?{classes:chatClasses(db,bridge,user.id),agentChat:bridge.agentChat(user.id)}:{})};
}
// Preserve the oldest canonical internal thread for each authorized class; no
// migration, history merging or new thread for an unresolved unified request.
function canonicalChatConversation(db,user,classId,{ownTransaction=true}={}){
  if(ownTransaction)db.exec('BEGIN IMMEDIATE');
  try{
    if(classId!==null&&!A.isClassTeacher(db,classId,user.id))throw new ToolError('forbidden','无权访问该班级会话');
    let conv=db.prepare('SELECT * FROM conversations WHERE teacher_id=? AND class_id IS ? ORDER BY created_at,rowid LIMIT 1').get(user.id,classId);
    if(!conv){
      conv={id:randomUUID(),created_at:new Date().toISOString(),class_id:classId,teacher_id:user.id,title:'教师会话'};
      db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(conv.id,user.id,classId,conv.title,conv.created_at);
    }
    if(ownTransaction)db.exec('COMMIT');return conv;
  }catch(e){if(ownTransaction)db.exec('ROLLBACK');throw e;}
}
// General chat is a separate, server-created null-scope conversation; it is
// never a default classroom or an implicit authorization for data tools.
function canonicalGeneralConversation(db,bridge,user) {
  if(!bridge.generalEnabled())throw new ToolError('forbidden','当前未授权普通会话');
  const key='general-chat:'+user.id,id=bridge.generalId(user.id);
  const previous=id&&db.prepare('SELECT * FROM conversations WHERE id=? AND teacher_id=? AND class_id IS NULL').get(id,user.id);
  if(previous)return previous;
  const conv={id:randomUUID(),teacher_id:user.id,class_id:null,title:'通用教师会话',created_at:new Date().toISOString()};
  db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(conv.id,conv.teacher_id,null,conv.title,conv.created_at);
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,conv.id);
  return conv;
}
function contextualChatRoute(db,bridge,teacherId,content){
  const classes=chatClasses(db,bridge,teacherId);
  if(bridge.agentChat(teacherId))return {status:'general',classId:null,classes,message:'由教学 Agent 根据语境确定任务班级。'};
  const route=resolveChatRoute(classes,content);
  if(route.status!=='needs_class'||!bridge.generalEnabled())return route;
  const body=content.normalize('NFKC').trim();
  // Selecting a classroom never authorizes publication; do not infer its target.
  if(body.startsWith('/')||/(?:发布|分发|发下去|布置|发给)/u.test(body))return route;
  const reference=/(?:这个班|那个班|本班|该班|刚才(?:那个)?班|这个班级|哪个学生|哪位学生|哪些学生|那个学生|哪个同学|哪些同学|那个同学|谁最菜|谁掌握|掌握度最低|掌握度最差|谁最低|最弱的学生|(?:学生|同学).*(?:掌握|学情|薄弱|怎么样))/u.test(body);
  const createPractice=/(?:生成|出|组|编|布置|设计)[^。！？!?]{0,20}(?:练习|试卷|题目|考题|作业|分层卷)/u.test(body)||/(?:出|组)[一二三四五六七八九十\d]*[份套道]?题/u.test(body);
  const dataRequest=createPractice||reference||/(?:哪个班|哪些班|跨班)/u.test(body)||/(?:学情|掌握度|错题|成绩|排名|批改记录|学生名单|收件人|作答记录|草稿|题库|作业)/u.test(body)&&/(?:请|帮|看|查|分析|统计|找|读|审|汇总|生成|修改|删除|关闭|打开|讲评|复盘|谁|哪|列|展示|最低|最差)/u.test(body);
  if(reference&&/(?:另一个班|前一个班|之前那个班|前面那个班|对比|相比|跨班|其他班)/u.test(body))return {...route,status:'ambiguous',message:'你指的是哪个班？请明确一个班级；多班查询需分别进行。'};
  if(reference){
    const recent=db.prepare(`SELECT c.class_id,m.created_at FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE c.teacher_id=? AND m.role='user' AND (c.class_id IS NULL AND c.id=(SELECT value FROM settings WHERE key=?) OR c.class_id IS NOT NULL)
      ORDER BY m.rowid DESC LIMIT 1`).get(teacherId,'general-chat:'+teacherId);
    const found=recent&&classes.find(c=>c.id===recent.class_id);
    const age=recent&&Date.now()-Date.parse(recent.created_at);
    if(found&&age>=0&&age<=30*60*1000)return {...route,status:'resolved',classId:found.id,candidates:[found],inferred:true,message:'沿用本次最近明确的班级。'};
  }
  if(dataRequest)return {...route,message:'你想查询或处理哪个班？请告诉我班级名称。'};
  return {...route,status:'general',classId:null,message:'普通会话，可以直接发送。'};
}
function safeChatContent(body,keys){
  return body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(k=>keys.includes(k))&&
    typeof body.content==='string'&&body.content.trim()&&body.content.length<=6000;
}
// The same write path serves both legacy and unified endpoints. All execution
// context comes from the actual authorized conversation, never a model argument.
function submitChatMessage(db,bridge,dispatcher,user,conv,content,attachments=[],{ownTransaction=true,messageId=null}={}){
  if(conv.teacher_id!==user.id||(conv.class_id&&!A.isClassTeacher(db,conv.class_id,user.id)))throw new ToolError('forbidden','无权访问该班级会话');
  if(conv.class_id===null&&bridge.generalId(user.id)===conv.id&&(!Array.isArray(attachments)||attachments.length))throw new ToolError('invalid_params','普通会话不接收附件，请明确班级');
  const id=messageId??randomUUID(),canQueue=!content.trim().startsWith('/')&&bridge.chatScope(user.id,conv.class_id,conv.id);
  if(canQueue&&(!content.trim()||content.length>6000))return [400,{error:'消息需为 1–6000 字符'}];
  if(canQueue){
    if(ownTransaction)db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(id,conv.id,'user',content,new Date().toISOString());
      const connected=bridge.queue(id);if(ownTransaction)db.exec('COMMIT');return [202,{ok:true,routed:'queued',connected,messageId:id}];
    }catch(e){if(ownTransaction)db.exec('ROLLBACK');throw e;}
  }
  let call=null;
  if(content.trim().startsWith('/')){
    if(conv.class_id===null&&bridge.generalId(user.id)===conv.id)throw new ToolError('invalid_params','普通会话没有班级范围，不能运行教学命令');
    call=parseSlashCommand(content);
    // Even same-owner resource IDs must agree with an explicitly scoped task.
    if(conv.class_id){
      const resourceChecks=[['draftId','drafts'],['assignmentId','assignments']];
      for(const [key,table] of resourceChecks)if(call.params[key]&&!db.prepare('SELECT 1 FROM '+table+' WHERE id=? AND class_id=? AND teacher_id=?').get(call.params[key],conv.class_id,user.id))
        throw new ToolError('forbidden','任务资源不属于确认的班级');
      if(call.params.studentId&&!A.isClassMember(db,conv.class_id,call.params.studentId))throw new ToolError('forbidden','学生不属于确认的班级');
    }
  }
  db.prepare('INSERT INTO messages(id,conversation_id,role,content,attachments,created_at) VALUES(?,?,?,?,?,?)')
    .run(id,conv.id,'user',content,JSON.stringify(attachments),new Date().toISOString());
  let toolResult=null;
  if(call){
    toolResult=dispatcher.dispatch(user,call.tool,call.action,call.params,{classId:conv.class_id});
    db.prepare('INSERT INTO messages(id,conversation_id,role,content,attachments,created_at) VALUES(?,?,?,?,?,?)')
      .run(randomUUID(),conv.id,'tool',JSON.stringify({tool:call.tool,action:call.action,result:toolResult}),'[]',new Date().toISOString());
  }
  return [200,{ok:true,toolResult,artifact:draftArtifact(db,user,conv,toolResult),routed:toolResult?'tool':'stored',messageId:id}];
}
export function createAppServer({ db, uploadDir = 'data/uploads', vika = bridgeConfig(process.env), loginThrottle = createLoginThrottle(LOGIN_THROTTLE),teacherAccountAdminIds=loadTeacherAccountAdminIds(db) }) {
  const manageTeacherAccounts=createTeacherAccountAdminCapability(db,teacherAccountAdminIds);
  const dispatcher = createDispatcher({
    db,
    handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()],
  });
  const bridge = createBridge(db,vika,{dispatcher});
  const publicationTickets=createPublicationTickets();
  const server = createServer(async (req, res) => {
    try {
      let url;
      try { url = new URL(req.url, 'http://localhost'); }
      catch { throw new RequestError(400, '无效请求地址', { close: true }); }
      const path = url.pathname;
      if (path.startsWith('/api/vika/')) {
        if (!vika) return sendJson(res,404,{});
        if (!bridge.authorized(req.headers.authorization)) return sendJson(res,401,{error:'Unauthorized'});
        if (req.method !== 'POST') return sendJson(res,405,{});
        const [status,data] = bridge.handle(path.slice('/api/vika/'.length),await readJson(req,12*MiB));
        return sendJson(res,status,data);
      }
      if (req.method === 'POST' && path === '/api/login') {
        const { username, password } = await readJson(req,16384);
        if (typeof (username ?? '') !== 'string' || typeof (password ?? '') !== 'string')
          return sendJson(res,400,{error:'用户名和密码须为字符串'});
        // 登录限流（I-37）：按「账号+来源」计连续失败，锁定期间连正确密码也拒
        const throttleKey = `${String(username ?? '')}|${req.socket.remoteAddress ?? ''}`;
        if (loginThrottle.check(throttleKey).locked) {
          return sendJson(res, 429, { error: '登录失败次数过多，请稍后再试' });
        }
        const user = A.verifyCredentials(db, username ?? '', password ?? '');
        if (!user) {
          loginThrottle.recordFailure(throttleKey);
          return sendJson(res, 401, { error: '用户名或密码不正确' });
        }
        loginThrottle.recordSuccess(throttleKey);
        const token = A.createSession(db, user.id);
        return sendJson(res, 200, { token, user });
      }
      if (req.method === 'POST' && path === '/api/logout') {
        const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? '');
        if (m) A.revokeSession(db, m[1]);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && path === '/api/student/me/password') {
        // 学生自助改密（I-33）：与教师改密同一口径——验旧密、新密至少 4 位、复用 resetPassword（改后全部会话失效）
        const user = authUser(db, req);
        if (!user) return sendJson(res, 401, { error: '未登录' });
        if (user.role !== 'student') return sendJson(res, 403, { error: '学生端只对学生开放' });
        const body = await readActorJson(db,req,user);
        const ok = A.verifyCredentials(db, user.username, String(body.currentPassword ?? ''));
        if (!ok) return sendJson(res, 400, { error: '当前密码不正确' });
        const next = String(body.newPassword ?? '');
        if (next.length < 4) return sendJson(res, 400, { error: '新密码至少 4 位' });
        A.resetPassword(db, user.id, next);
        return sendJson(res, 200, { ok: true, relogin: true });
      }

      const studentMatch = /^\/api\/student\/assignments(?:\/([\w-]+))?$/.exec(path);
      if (studentMatch) {
        const user = authUser(db, req);
        if (!user) return sendJson(res, 401, { error: '未登录' });
        if (user.role !== 'student') return sendJson(res, 403, { error: '学生端只对学生开放' });
        const assignmentId = studentMatch[1];
        if (req.method === 'GET' && !assignmentId) {
          return sendJson(res, 200, { assignments: studentAssignments(db, user.id) });
        }
        if (req.method === 'GET' && assignmentId) {
          return sendJson(res, 200, studentAssignmentDetail(db, user.id, assignmentId));
        }
      }
      const receiptMatch=/^\/api\/student\/assignments\/([\w-]+)\/receipt\/([-_A-Za-z0-9]{16,128})$/.exec(path);
      if(req.method==='GET'&&receiptMatch){
        const user=authUser(db,req);
        if(!user)return sendJson(res,401,{error:'未登录'});
        if(user.role!=='student')return sendJson(res,403,{error:'学生端只对学生开放'});
        const receipt=lookupSubmissionReceipt(db,user.id,receiptMatch[1],receiptMatch[2]);
        return receipt?sendJson(res,200,{receipt}):sendJson(res,404,{error:'未发现该提交的回执'});
      }
      const submitMatch = /^\/api\/student\/assignments\/([\w-]+)\/submit$/.exec(path);
      if (req.method === 'POST' && submitMatch) {
        const user = authUser(db, req);
        if (!user) return sendJson(res, 401, { error: '未登录' });
        if (user.role !== 'student') return sendJson(res, 403, { error: '学生端只对学生开放' });
        const body = await readActorJson(db,req,user,4*MiB);
        const receipt = submitAnswers(db, user.id, submitMatch[1], body.answers ?? {}, {
          kind: body.kind ?? 'initial', hintSeen: !!body.hintSeen,requestKey:body.requestKey??null,
        });
        return sendJson(res, 200, { receipt });
      }

      // ---- 站内通知（I-36）：师生共用，只按登录用户本人收口 ----
      if (req.method === 'GET' && path === '/api/notifications') {
        const user = authUser(db, req);
        if (!user) return sendJson(res, 401, { error: '未登录' });
        return sendJson(res, 200, listNotifications(db, user.id));
      }
      if (req.method === 'POST' && path === '/api/notifications/read') {
        const user = authUser(db, req);
        if (!user) return sendJson(res, 401, { error: '未登录' });
        const body = await readActorJson(db,req,user);
        return sendJson(res, 200, markNotificationsRead(db, user.id, body.id ?? null));
      }

      // ---- 教师端（I-13）----
      if (path.startsWith('/api/teacher/') || path.startsWith('/api/conversations')) {
        const user = authUser(db, req);
        if (!user) return sendJson(res, 401, { error: '未登录' });
        if (user.role !== 'teacher') return sendJson(res, 403, { error: '教师端只对教师开放' });
        // All teacher JSON mutations pass one body/identity gate before
        // fetching drafts, classes, accounts or conversations. This also
        // prevents stale pre-upload resource snapshots after a scope change.
        const actorBody = ['POST','PUT'].includes(req.method)
          ? await readActorJson(db,req,user,teacherJsonLimit(path,req.method),
              /\/students\/import$/.test(path) ? '学生清单格式无效'
              : /\/students\/[\w-]+\/reset-password$/.test(path) ? '新密码格式无效' : undefined)
          : undefined;


        if (req.method === 'GET' && path === '/api/teacher/commands') {
          return sendJson(res, 200, { commands: SLASH_COMMANDS });
        }
        if (req.method === 'GET' && path === '/api/teacher/classes') {
          return sendJson(res, 200, { classes: A.listTeacherClasses(db, user.id) });
        }
        if (req.method === 'POST' && path === '/api/teacher/classes') {
          const body = actorBody;
          return sendJson(res, 200, { class: A.createClass(db, user.id, body.name ?? '') });
        }
        if (req.method === 'GET' && path === '/api/teacher/criteria') {
          const unit = url.searchParams.get('unit') ?? '';
          return sendJson(res, 200, {
            current: C.getCurrentCriteria(db, unit,user.id),
            versions: C.listCriteriaVersions(db, unit,user.id),
            goals: C.listGoals(db, unit,user.id),
          });
        }
        // ---- 出题页接口（I-25）：题库、配额上下文、草稿全链，复用既有 dispatcher 动作 ----
        if (req.method === 'GET' && path === '/api/teacher/question-bank') {
          return sendJson(res, 200, {
            questions: listQuestionBank(db, {
              unit: url.searchParams.get('unit') || undefined,
              difficulty: url.searchParams.get('difficulty') || undefined,
              q: url.searchParams.get('q') || undefined,
            },user.id),
            units: [...new Set(listQuestionBank(db,{},user.id).map((x) => x.unit))],
          });
        }
        if (req.method === 'POST' && path === '/api/teacher/question-bank') {
          // 题库界面管理（I-31）：新增题目，校验与去重在数据层（与导入同口径）
          const body = actorBody;
          return sendJson(res, 200, { question: createQuestion(db, body,user.id) });
        }
        const bankMatch = /^\/api\/teacher\/question-bank\/([\w-]+)$/.exec(path);
        if (bankMatch && req.method === 'PUT') {
          const body = actorBody;
          return sendJson(res, 200, { question: updateQuestion(db, bankMatch[1], body,user.id) });
        }
        if (bankMatch && req.method === 'DELETE') {
          // 只删题库行；已发布作业的题目快照不受影响
          return sendJson(res, 200, deleteQuestion(db, bankMatch[1],user.id));
        }
        if (req.method === 'GET' && path === '/api/teacher/build-context') {
          const classId = url.searchParams.get('classId');
          if (!classId || !A.isClassTeacher(db, classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const data = dispatcher.dispatch(user, 'homework_build', 'context', {
            unit: url.searchParams.get('unit') ?? '',
          }, { classId });
          return sendJson(res, 200, data);
        }
        if (req.method === 'GET' && path === '/api/teacher/quotas') {
          // 配额配置页（I-30）：数据层 getQuotas/setQuotas 已存在（I-08），此处只做 HTTP 适配与校验
          const classId = url.searchParams.get('classId');
          if (!classId || !A.isClassTeacher(db, classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const {quotas,errors,typeMixInvalid}=getQuotaState(db,classId);
          return sendJson(res, 200, { quotas, ...(typeMixInvalid?{typeMixInvalid:true}:{}), ...(errors.length ? {warning: '历史配额无效，请检查后重新保存：'+errors.join('；')} : {}) });
        }
        if (req.method === 'PUT' && path === '/api/teacher/quotas') {
          const body = actorBody;
          if (!body.classId || !A.isClassTeacher(db, body.classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          // An empty object (or omitted/null legacy value) explicitly resets defaults.
          try { return sendJson(res,200,{quotas:setQuotas(db,body.classId,body.quotas ?? {})}); }
          catch(e){if(e instanceof QuotaValidationError)return sendJson(res,400,{error:e.message});throw e;}
        }
        if (req.method === 'GET' && path === '/api/teacher/drafts') {
          const classId = url.searchParams.get('classId');
          if (!classId || !A.isClassTeacher(db, classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const drafts = db.prepare(
            `SELECT d.*, (SELECT COUNT(*) FROM draft_items WHERE draft_id = d.id) AS item_count
             FROM drafts d WHERE d.class_id = ? AND d.teacher_id = ? ORDER BY d.updated_at DESC`,
          ).all(classId, user.id);
          return sendJson(res, 200, { drafts });
        }
        if (req.method === 'POST' && path === '/api/teacher/drafts') {
          const body = actorBody;
          if (!body.classId || !A.isClassTeacher(db, body.classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const data = dispatcher.dispatch(user, 'homework_build', 'save_draft', {
            title: body.title, unit: body.unit ?? '', items: body.items ?? [],
          }, { classId: body.classId });
          return sendJson(res, 200, data);
        }
        const revProposalMatch=/^\/api\/teacher\/revision-proposals\/([\w-]+)(?:\/(confirm|discard))?$/.exec(path);
        if(revProposalMatch){
          const [,id,action]=revProposalMatch;
          const view=revisionProposalView(db,user,id);
          if(!view)return sendJson(res,404,{error:'修订提案不存在或无权访问'});
          if(req.method==='GET'&&!action)return sendJson(res,200,{proposal:view});
          if(req.method==='POST'&&action==='discard')return sendJson(res,200,discardRevisionProposal(db,user,id));
          if(req.method==='POST'&&action==='confirm'){
            const body=actorBody;
            try{return sendJson(res,200,confirmRevisionProposal(db,bridge,user,id,body?.confirmation));}
            catch(e){if(e instanceof ToolError&&['stale_draft','invalid_state'].includes(e.code))return sendJson(res,409,{error:e.message,code:e.code});throw e;}
          }
        }
        const draftMatch = /^\/api\/teacher\/drafts\/([\w-]+)(?:\/(revise|publish|preview-publish|publish-confirmed|cancel-publish|revision-request|recommend-recipients))?$/.exec(path);
        if (draftMatch) {
          const [, draftId, action] = draftMatch;
          const draft = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
          if (!draft) return sendJson(res, 404, { error: '草稿不存在' });
          if (draft.teacher_id !== user.id || !A.isClassTeacher(db,draft.class_id,user.id)) return sendJson(res, 403, { error: '无权访问他人草稿或班级' });
          if (req.method === 'GET' && !action) {
            const items = db.prepare('SELECT * FROM draft_items WHERE draft_id = ? ORDER BY ordinal').all(draftId)
              .map((it) => ({
                ...it,
                original_classification: JSON.parse(it.original_classification),
                final_classification: JSON.parse(it.final_classification),
              }));
            const scopeIssue=C.draftScopeIssue(db,draft,items,user.id);
            const criteriaLocked=!C.canUseCriteria(db,draft.criteria_version_id,draft.unit,user.id);
            return sendJson(res, 200, {draft,items,scopeIssue,criteriaLocked,publishableVariants:scopeIssue?[]:publishableVariants(items,JSON.parse(draft.quotas)),aiRevisionEnabled:!scopeIssue&&bridge.canRevision(user.id,draft.class_id)});
          }
          if(req.method==='GET'&&action==='recommend-recipients'){
            const recommendation=recommendRecipients(db,user.id,draftId);
            return recommendation?sendJson(res,200,{recommendation}):sendJson(res,409,{error:'仅未发布草稿可获取分层建议'});
          }
          if(req.method==='POST'&&action==='revision-request'){
            if(!bridge.canRevision(user.id,draft.class_id))return sendJson(res,403,{error:'当前接入未启用合成教学修订建议'});
            const body=actorBody;
            try{return sendJson(res,202,createRevisionRequest(db,bridge,user,draft.class_id,draftId,body));}
            catch(e){if(e instanceof ToolError&&['stale_draft','invalid_state'].includes(e.code))return sendJson(res,409,{error:e.message,code:e.code});throw e;}
          }
          if (req.method === 'PUT' && !action) {
            if(draft.status!=='draft') return sendJson(res,409,{error:'已发布草稿不可修改'});
            const body=actorBody;
            if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['expectedRevision','title','items'].includes(k)))return sendJson(res,400,{error:'无效草稿编辑参数'});
            try{
              const result=reviseDraftContent({db,actor:user},{draftId,...body});
              return sendJson(res,200,result);
            }catch(e){if(e instanceof ToolError&&e.code==='stale_draft')return sendJson(res,409,{error:e.message,code:e.code});throw e;}
          }
          if (req.method === 'POST' && action === 'revise') {
            const body = actorBody;
            const data = dispatcher.dispatch(user, 'homework_build', 'revise_classification', {
              draftId, itemId: body.itemId, classification: body.classification ?? {},
            }, { classId: draft.class_id });
            return sendJson(res, 200, data);
          }
          if(req.method==='POST'&&action==='cancel-publish'){
            const body=actorBody;
            publicationTickets.cancel(user.id,draftId,body?.confirmation);
            return sendJson(res,200,{ok:true});
          }
          if (req.method === 'POST' && (action === 'preview-publish'||action === 'publish-confirmed')) {
            const body=actorBody;
            const params=guiPublicationParams(draftId,body);
            if(!params) return sendJson(res,400,{error:'请明确选择学生、变体及提示支持，收件人不能为空'});
            const scopeIssue=C.draftScopeIssue(db,draft,db.prepare('SELECT goal_id FROM draft_items WHERE draft_id=?').all(draftId),user.id);
            if(scopeIssue)return sendJson(res,400,{error:scopeIssue});
            const preview=publicationPreview(db,user.id,draft.class_id,params);
            if(action==='preview-publish') return preview
              ? sendJson(res,200,{preview:publicationTickets.issue(user.id,draftId,preview)}) : sendJson(res,400,{error:'草稿、班级名单、变体或截止时间无效'});
            if(!publicationTickets.consume(user.id,draftId,body.confirmation,preview))
              return sendJson(res,409,{error:'发布范围已变更或未确认，请重新预览'});
            const data=dispatcher.dispatch(user,'homework_assign','publish',
              {draftId,recipients:publicationRecipients(preview),dueAt:preview.dueAt??undefined},{classId:draft.class_id});
            return sendJson(res,200,data);
          }
          if (req.method === 'POST' && action === 'publish') {
            const body = actorBody;
            if(!body||typeof body!=='object'||Array.isArray(body)) return sendJson(res,400,{error:'无效发布参数'});
            if(Object.hasOwn(body,'recipients')) return sendJson(res,400,{error:'指定名单须先预览并确认'});
            const data = dispatcher.dispatch(user, 'homework_assign', 'publish', { draftId, dueAt: body.dueAt }, { classId: draft.class_id });
            return sendJson(res, 200, data);
          }
          if (req.method === 'DELETE' && !action) {
            // 草稿删除（I-32）：归属校验已在上方（他人草稿 403），数据层再验状态
            const data = dispatcher.dispatch(user, 'homework_build', 'delete_draft', { draftId }, { classId: draft.class_id });
            return sendJson(res, 200, data);
          }
        }
        // ---- 管理页接口（I-17）：全部复用既有数据层函数，只做 HTTP 适配与权限转译 ----
        if(req.method==='GET'&&path==='/api/teacher/me'){
          return sendJson(res,200,{
            user:{id:user.id,username:user.username,displayName:user.display_name,role:user.role},
            capabilities:{manageTeacherAccounts:manageTeacherAccounts(user)}
          });
        }
        if(path==='/api/teacher/accounts'&&['GET','POST'].includes(req.method)){
          if(!manageTeacherAccounts(user))return sendJson(res,403,{error:'此操作需要教师账号管理员权限',code:'forbidden'});
          if(req.method==='GET')return sendJson(res,200,{teachers:A.listTeachers(db)});
          const body=actorBody;
          if(!manageTeacherAccounts(authUser(db,req)))return sendJson(res,403,{error:'此操作需要教师账号管理员权限',code:'forbidden'});
          const fields=['username','displayName','password'];
          if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==fields.length||
              fields.some(k=>!Object.hasOwn(body,k)||typeof body[k]!=='string'||!body[k].trim()))
            return sendJson(res,400,{error:'教师账号仅允许用户名、显示名与初始密码'});
          const {username:rawUsername,displayName:rawName,password}=body;
          if(password.length<4)return sendJson(res,400,{error:'初始密码至少 4 位'});
          try{
            const created=A.createUser(db,{role:'teacher',username:rawUsername.trim(),displayName:rawName.trim(),password});
            return sendJson(res,200,{user:{id:created.id,username:created.username,displayName:created.display_name}});
          }catch(e){
            if(/UNIQUE constraint failed/.test(String(e?.message??e)))return sendJson(res,400,{error:'用户名已被占用'});
            throw e;
          }
        }
        const teacherResetMatch=/^\/api\/teacher\/accounts\/([\w-]+)\/reset-password$/.exec(path);
        if(req.method==='POST'&&teacherResetMatch){
          if(!manageTeacherAccounts(user))return sendJson(res,403,{error:'此操作需要教师账号管理员权限',code:'forbidden'});
          const target=db.prepare('SELECT id,role FROM users WHERE id=?').get(teacherResetMatch[1]);
          if(!target)return sendJson(res,404,{error:'账号不存在'});
          if(target.role!=='teacher')return sendJson(res,400,{error:'该账号不是教师，学生密码请在班级页重置'});
          if(target.id===user.id)return sendJson(res,400,{error:'本人密码请通过自助改密修改'});
          const body=actorBody;
          if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||
             !Object.hasOwn(body,'password')||typeof body.password!=='string'||body.password.length<4)
            return sendJson(res,400,{error:'新密码至少 4 位，且仅允许 password 字段'});
          if(!manageTeacherAccounts(authUser(db,req)))return sendJson(res,403,{error:'此操作需要教师账号管理员权限',code:'forbidden'});
          if(!A.resetPassword(db,target.id,body.password,{expectedRole:'teacher'}))return sendJson(res,403,{error:'教师账号权限已变化',code:'forbidden'});
          return sendJson(res,200,{ok:true});
        }
        if (req.method === 'POST' && path === '/api/teacher/me/password') {
          const body = actorBody;
          const ok = A.verifyCredentials(db, user.username, String(body.currentPassword ?? ''));
          if (!ok) return sendJson(res, 400, { error: '当前密码不正确' });
          const next = String(body.newPassword ?? '');
          if (next.length < 4) return sendJson(res, 400, { error: '新密码至少 4 位' });
          A.resetPassword(db, user.id, next);
          return sendJson(res, 200, { ok: true, relogin: true });
        }
        const classStudentsMatch = /^\/api\/teacher\/classes\/([\w-]+)\/students$/.exec(path);
        if (req.method === 'GET' && classStudentsMatch) {
          if (!A.isClassTeacher(db, classStudentsMatch[1], user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          return sendJson(res, 200, { students: A.listClassStudents(db, user.id, classStudentsMatch[1]) });
        }
        const importMatch = /^\/api\/teacher\/classes\/([\w-]+)\/students\/import$/.exec(path);
        if (req.method === 'POST' && importMatch) {
          if (!A.isClassTeacher(db, importMatch[1], user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const body = actorBody;
          const fields = ['displayName', 'username', 'password'];
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).length !== 1 || !Object.hasOwn(body, 'students') ||
              !Array.isArray(body.students) || !body.students.length ||
              body.students.some(s => !s || typeof s !== 'object' || Array.isArray(s) ||
                Object.keys(s).length !== fields.length ||
                fields.some(k => !Object.hasOwn(s, k) || typeof s[k] !== 'string' || !s[k].trim()))) {
            return sendJson(res, 400, { error: '学生清单仅允许姓名 displayName、用户名 username 和密码 password' });
          }
          const students = body.students.map(({ displayName, username, password }) => ({ displayName, username, password }));
          const created = A.importStudents(db, user.id, importMatch[1], students);
          return sendJson(res, 200, { created: created.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name })) });
        }
        const resetMatch = /^\/api\/teacher\/students\/([\w-]+)\/reset-password$/.exec(path);
        if (req.method === 'POST' && resetMatch) {
          const body = actorBody;
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).length !== 1 || typeof body.password !== 'string' || body.password.length < 4) {
            return sendJson(res, 400, { error: '新密码至少 4 位且须为字符串' });
          }
          if (!A.resetStudentPassword(db, user.id, resetMatch[1], body.password)) {
            return sendJson(res, 403, { error: '该学生不在你负责的班级中' });
          }
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'POST' && path === '/api/teacher/criteria') {
          const body = actorBody;
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(k=>!['unit','content'].includes(k)) ||
              typeof body.unit!=='string'||!body.unit.trim())
            return sendJson(res,400,{error:'判据仅允许单元名与内容，归属由当前教师身份决定'});
          const saved = C.saveCriteria(db, {
            scopeKey: body.unit, content: body.content ?? {}, createdBy: user.id,
          });
          return sendJson(res, 200, { criteria: saved });
        }
        if (req.method === 'POST' && path === '/api/teacher/goals') {
          const body = actorBody;
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(k=>!['unit','name','kind'].includes(k)) ||
              typeof body.unit!=='string'||!body.unit.trim()||typeof body.name!=='string'||!body.name.trim()||
              (body.kind!==undefined&&!['unit_target','observation'].includes(body.kind)))
            return sendJson(res,400,{error:'目标仅允许单元、名称与类型，归属由当前教师身份决定'});
          const goal = C.createGoal(db, {
            unit:body.unit,name:body.name,kind:body.kind??'unit_target',ownerTeacherId:user.id,
          });
          return sendJson(res, 200, { goal });
        }
        if (req.method === 'GET' && path === '/api/teacher/assignments') {
          const classId = url.searchParams.get('classId');
          if (!classId || !A.isClassTeacher(db, classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const rows = db.prepare(
            'SELECT id, title, unit, status, published_at, due_at, revision_open FROM assignments WHERE class_id = ? ORDER BY published_at DESC',
          ).all(classId);
          return sendJson(res, 200, { assignments: rows.map((r) => ({ ...r, expired: assignmentExpired(r) })) });
        }
        const revMatch = /^\/api\/teacher\/assignments\/([\w-]+)\/revision$/.exec(path);
        if (req.method === 'POST' && revMatch) {
          // 订正开关（I-26）：复用数据层 setRevisionOpen（内含归属校验），不新写逻辑
          const body = actorBody;
          return sendJson(res, 200, setRevisionOpen(db, user.id, revMatch[1], !!body.open));
        }
        if (req.method === 'GET' && path === '/api/teacher/dashboard') {
          // 看板数据全部经 /check 同一分发路径现算，不另算一套口径
          const classId = url.searchParams.get('classId');
          const assignmentId = url.searchParams.get('assignmentId') ?? undefined;
          if (!classId) return sendJson(res, 400, { error: '须给出 classId' });
          const summary = dispatcher.dispatch(user, 'homework_check', 'review_summary',
            assignmentId ? { assignmentId } : {}, { classId });
          const subs = dispatcher.dispatch(user, 'homework_check', 'submissions',
            { assignmentId: summary.assignmentId }, { classId });
          const learning = dispatcher.dispatch(user, 'homework_check', 'learning', {}, { classId });
          return sendJson(res, 200, { summary, submissions: subs.students, learning });
        }
        if (req.method === 'GET' && path === '/api/teacher/dashboard-export') {
          // 成绩导出 CSV（I-35）：与看板同一分发路径现算同两份数据（submissions＋learning），不另算口径
          const classId = url.searchParams.get('classId');
          const assignmentId = url.searchParams.get('assignmentId');
          if (!classId || !assignmentId) return sendJson(res, 400, { error: '须给出 classId 与 assignmentId' });
          if (!A.isClassTeacher(db, classId, user.id)) {
            return sendJson(res, 403, { error: '无权访问该班级' });
          }
          const subs = dispatcher.dispatch(user, 'homework_check', 'submissions', { assignmentId }, { classId });
          const learning = dispatcher.dispatch(user, 'homework_check', 'learning', {}, { classId });
          const csv = buildScoreCsv(db, { assignmentId, students: subs.students, learning });
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="scores-${assignmentId}.csv"`,
          });
          return res.end('\uFEFF' + csv);
        }
        if (req.method === 'GET' && path === '/api/teacher/student-detail') {
          const detail = dispatcher.dispatch(user, 'homework_check', 'student_detail', {
            studentId: url.searchParams.get('studentId'),
            assignmentId: url.searchParams.get('assignmentId') ?? undefined,
          }, { classId: url.searchParams.get('classId') });
          return sendJson(res, 200, detail);
        }
        if (req.method==='POST'&&['/api/teacher/correct','/api/teacher/judge'].includes(path)){
          const body=actorBody,{answerId,verdict,expectedJudgmentId}=body;
          const correcting=path.endsWith('/correct');
          if(!answerId||!['correct','partial','wrong','unjudgeable'].includes(verdict))
            return sendJson(res,400,{error:'须给出 answerId 与合法 verdict'});
          const row=db.prepare(`SELECT a.class_id FROM answers an
            JOIN submissions s ON s.id=an.submission_id
            JOIN assignments a ON a.id=s.assignment_id WHERE an.id=?`).get(answerId);
          if(!row)return sendJson(res,404,{error:'作答不存在'});
          // classId is a consistency assertion, never a source of authority.
          if(Object.hasOwn(body,'classId')&&(typeof body.classId!=='string'||body.classId!==row.class_id))
            return sendJson(res,403,{error:'作答不属于当前班级',code:'forbidden'});
          const params=correcting?{answerId,verdict,reason:body.reason===undefined?'':body.reason,expectedJudgmentId}:
            {answerId,verdict,cause:body.cause===undefined?'':body.cause,expectedJudgmentId};
          try{
            return sendJson(res,200,dispatcher.dispatch(user,'homework_check',correcting?'correct':'manual_judge',params,{classId:row.class_id}));
          }catch(e){
            if(e instanceof ToolError&&e.code==='stale_judgment')return sendJson(res,409,{error:e.message,code:e.code});
            if(e instanceof ToolError&&e.code==='forbidden'&&(Object.hasOwn(body,'expectedJudgmentId')||Object.hasOwn(body,'classId')))
              return sendJson(res,403,{error:e.message,code:e.code});
            throw e;
          }
        }
        // Unified teacher timeline is presentation-only. The DB and bridge
        // retain per-class internal threads, jobs and publication authorizations.
        if(req.method==='GET'&&path==='/api/teacher/chat/messages'){
          const cursor=Number(url.searchParams.get('after')||0);
          if(!Number.isSafeInteger(cursor)||cursor<0)return sendJson(res,400,{error:'无效游标'});
          // Keep the owner/class list, history rows and delivery metadata on the
          // same read snapshot, including when another writer changes ownership.
          db.exec('BEGIN');
          let history;
          try{history=readChatHistory(db,bridge,user,ownedChatConversations(db,user.id),cursor,{allOwned:true});db.exec('COMMIT');}
          catch(e){db.exec('ROLLBACK');throw e;}
          return sendJson(res,200,history);
        }
        if(req.method==='POST'&&path==='/api/teacher/chat/resolve'){
          const body=actorBody;
          if(!safeChatContent(body,['content']))return sendJson(res,400,{error:'消息需为 1–6000 字符',code:'invalid_content'});
          return sendJson(res,200,contextualChatRoute(db,bridge,user.id,body.content));
        }
        if(req.method==='POST'&&path==='/api/teacher/chat/a2ui-action'){
          const body=actorBody,fields=['messageId','surfaceId','componentId'];
          if(!body||Object.keys(body).length!==fields.length||!fields.every(k=>typeof body[k]==='string'&&/^[\w-]{1,128}$/.test(body[k])))
            return sendJson(res,400,{error:'无效交互标识',code:'invalid_action'});
          if(!bridge.agentChat(user.id))return sendJson(res,403,{error:'当前未授权交互式 A2UI',code:'forbidden'});
          db.exec('BEGIN IMMEDIATE');
          try{
            const row=db.prepare("SELECT m.*,j.id AS reply_job_id,j.reply_input,j.reply FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN vika_jobs j ON j.reply_id=m.id JOIN messages original ON original.id=j.id AND original.conversation_id=m.conversation_id AND original.role='user' WHERE m.id=? AND m.role='assistant' AND c.teacher_id=? AND c.class_id IS NULL AND c.id=?").get(body.messageId,user.id,bridge.generalId(user.id));
            const conv=row&&db.prepare('SELECT * FROM conversations WHERE id=?').get(row.conversation_id);
            const ui=row&&row.reply===row.content&&parseA2UIReply(row.reply_input,{allowActions:true});
            const recorded=ui?.messages&&row.content==='AI 建议：'+ui.text?ui.messages:null;
            const action=a2uiButtons(recorded).find(b=>b.surfaceId===body.surfaceId&&b.componentId===body.componentId);
            if(!action||!conv||!a2uiActionEligible(db,bridge,user,conv,row.reply_job_id,row.id)||revisionProposalView(db,user,row.reply_job_id)){
              db.exec('ROLLBACK');return sendJson(res,404,{error:'交互操作不存在或已失效',code:'invalid_action'});
            }
            const id=a2uiActionId(user.id,row.id,body.surfaceId,body.componentId);
            const existing=db.prepare("SELECT m.content FROM messages m JOIN vika_jobs j ON j.id=m.id WHERE m.id=? AND m.conversation_id=? AND m.role='user'").get(id,conv.id);
            const meta={classId:null,scope:'general',conversationId:conv.id};
            if(existing){
              db.exec('COMMIT');
              return sendJson(res,200,{ok:true,routed:'queued',messageId:id,replayed:true,...meta});
            }
            // Recover no content, parameters, class, or executable code from the
            // client. Use the existing teacher write+queue transaction only.
            const [status,out]=submitChatMessage(db,bridge,dispatcher,user,conv,action.content,[],{ownTransaction:false,messageId:id});
            if(status!==202){db.exec('ROLLBACK');return sendJson(res,status>=400?status:409,status>=400?out:{error:'交互操作无法进入教学队列'});}
            const sourceClassId=db.prepare("SELECT result_json FROM vika_tool_steps WHERE job_id=? AND status='done' ORDER BY ordinal").all(row.reply_job_id)
              .map(x=>JSON.parse(x.result_json)).find(x=>x.ok&&x.classId)?.classId??null;
            db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('a2ui-click:'+id,JSON.stringify({
              messageId:row.id,jobId:row.reply_job_id,surfaceId:body.surfaceId,componentId:body.componentId,classId:sourceClassId}));
            db.exec('COMMIT');return sendJson(res,status,{...out,...meta});
          }catch(e){db.exec('ROLLBACK');throw e;}
        }
        if(req.method==='POST'&&path==='/api/teacher/chat/messages'){
          const body=actorBody;
          if(!safeChatContent(body,['classId','content']))return sendJson(res,400,{error:'消息需为 1–6000 字符',code:'invalid_content'});
          const route=contextualChatRoute(db,bridge,user.id,body.content);
          if(typeof body.classId==='string'&&body.classId&&!A.isClassTeacher(db,body.classId,user.id))return sendJson(res,403,{error:'无权操作该班级',code:'forbidden'});
          // A confirmed class does not authorize direct publication. All
          // publication requests require a separate preview and confirmation.
          if(!bridge.agentChat(user.id)&&isDirectChatPublication(body.content))return sendJson(res,400,{error:CHAT_PUBLICATION_CONFIRMATION,code:'publication_requires_confirmation',route});
          if(route.status==='general'){
            if(!bridge.agentChat(user.id)&&body.classId!==null&&body.classId!==undefined)return sendJson(res,400,{error:'普通会话不绑定先前班级',code:'route_conflict',route});
            db.exec('BEGIN IMMEDIATE');
            try{
              const conv=canonicalGeneralConversation(db,bridge,user);
              const [status,out]=submitChatMessage(db,bridge,dispatcher,user,conv,body.content,[],{ownTransaction:false});
              if(status>=400){db.exec('ROLLBACK');return sendJson(res,status,out);}
              db.exec('COMMIT');
              return sendJson(res,status,{...out,classId:null,scope:'general',conversationId:conv.id});
            }catch(e){db.exec('ROLLBACK');throw e;}
          }
          if(typeof body.classId!=='string'||!body.classId)return sendJson(res,400,{error:'请先确认任务班级',code:'needs_class',route});
          if(route.status==='ambiguous'||route.status==='unknown'||(route.status==='resolved'&&route.classId!==body.classId))
            return sendJson(res,400,{error:route.status==='resolved'?'任务文字中的班级与确认目标不同':route.message,code:'route_conflict',route});
          if(!body.content.trim().startsWith('/')&&bridge.scope(user.id,body.classId)){
            // Canonical thread, user message and queue admission share one
            // transaction. Full queue must not create an empty new thread.
            db.exec('BEGIN IMMEDIATE');
            try{
              const conv=canonicalChatConversation(db,user,body.classId,{ownTransaction:false});
              const [status,out]=submitChatMessage(db,bridge,dispatcher,user,conv,body.content,[],{ownTransaction:false});
              if(status>=400){db.exec('ROLLBACK');return sendJson(res,status,out);}
              db.exec('COMMIT');
              return sendJson(res,status,{...out,classId:conv.class_id,conversationId:conv.id});
            }catch(e){db.exec('ROLLBACK');throw e;}
          }
          const conv=canonicalChatConversation(db,user,body.classId);
          const [status,out]=submitChatMessage(db,bridge,dispatcher,user,conv,body.content);
          return sendJson(res,status,{...out,classId:conv.class_id,conversationId:conv.id});
        }
        // Legacy per-class endpoint remains fully compatible; explicit
        // attachments and older clients can still resolve a canonical thread.
        if(req.method==='POST'&&path==='/api/teacher/conversation'){
          const body=actorBody,classId=body.classId??null;
          if(classId!==null&&(typeof classId!=='string'||!A.isClassTeacher(db,classId,user.id)))return sendJson(res,403,{error:'无权访问该班级会话'});
          const conv=canonicalChatConversation(db,user,classId);
          return sendJson(res,200,{conversation:{id:conv.id,classId,title:conv.title}});
        }
        if(req.method==='GET'&&path==='/api/teacher/conversation/messages'){
          const classId=url.searchParams.get('classId')||null,cursor=Number(url.searchParams.get('after')||0);
          if(classId&&!A.isClassTeacher(db,classId,user.id))return sendJson(res,403,{error:'无权访问该班级会话'});
          if(!Number.isSafeInteger(cursor)||cursor<0)return sendJson(res,400,{error:'无效游标'});
          const conversations=db.prepare('SELECT * FROM conversations WHERE teacher_id=? AND class_id IS ? ORDER BY created_at,rowid').all(user.id,classId);
          return sendJson(res,200,readChatHistory(db,bridge,user,conversations,cursor,{classId}));
        }
        if (req.method === 'POST' && path === '/api/conversations') {
          const body = actorBody;
          const classId = body.classId ?? null;
          if (classId && !A.isClassTeacher(db, classId, user.id)) {
            return sendJson(res, 403, { error: '无权在该班级下建会话' });
          }
          if(body.title!==undefined&&(typeof body.title!=='string'||body.title.length>120))return sendJson(res,400,{error:'会话名称过长或无效'});
          const conv = { id: randomUUID(), created_at: new Date().toISOString() };
          db.prepare('INSERT INTO conversations (id, teacher_id, class_id, title, created_at) VALUES (?,?,?,?,?)')
            .run(conv.id, user.id, classId, body.title ?? '', conv.created_at);
          return sendJson(res, 200, { conversation: { id: conv.id, classId, title: body.title ?? '' } });
        }
        if (req.method === 'GET' && path === '/api/conversations') {
          const rows = db.prepare("SELECT c.*,(SELECT substr(m.content,1,70) FROM messages m WHERE m.conversation_id=c.id AND m.role='user' AND trim(m.content)<>'' ORDER BY m.rowid LIMIT 1) AS preview FROM conversations c WHERE c.teacher_id=? AND (c.class_id IS NULL OR EXISTS(SELECT 1 FROM classes k WHERE k.id=c.class_id AND k.teacher_id=c.teacher_id)) ORDER BY c.created_at DESC,c.rowid DESC").all(user.id);
          return sendJson(res, 200, { conversations: rows });
        }
        const teacherActionMatch=/^\/api\/conversations\/([\w-]+)\/teacher-action\/([\w-]+)$/.exec(path);
        if(req.method==='POST'&&teacherActionMatch){
          const conv=db.prepare('SELECT * FROM conversations WHERE id=? AND teacher_id=?').get(teacherActionMatch[1],user.id);
          if(!conv)return sendJson(res,404,{error:'会话不存在'});
          if(conv.class_id&&!A.isClassTeacher(db,conv.class_id,user.id))return sendJson(res,403,{error:'无权访问该班级会话'});
          const body=actorBody;
          if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['confirmation','decision'].includes(k)))return sendJson(res,400,{error:'确认参数无效'});
          const [status,data]=bridge.confirmTeacherAction(user,conv,teacherActionMatch[2],dispatcher,body.confirmation,body.decision);
          return sendJson(res,status,data);
        }
        const confirmMatch = /^\/api\/conversations\/([\w-]+)\/confirm\/([\w-]+)$/.exec(path);
        if (req.method === 'POST' && confirmMatch) {
          const conv = db.prepare('SELECT * FROM conversations WHERE id=? AND teacher_id=?').get(confirmMatch[1],user.id);
          if (!conv) return sendJson(res,404,{error:'会话不存在'});
          if(conv.class_id&&!A.isClassTeacher(db,conv.class_id,user.id))return sendJson(res,403,{error:'无权访问该班级会话'});
          const body=actorBody;
          const [status,data] = bridge.confirm(user,conv,confirmMatch[2],dispatcher,body.confirmation);
          return sendJson(res,status,{...data,artifact:draftArtifact(db,user,conv.class_id?conv:{...conv,class_id:bridge.chatPublication(user,conv,confirmMatch[2])?.classId},data.toolResult)});
        }
        const msgMatch = /^\/api\/conversations\/([\w-]+)\/messages$/.exec(path);
        if (req.method === 'GET' && msgMatch) {
          const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND teacher_id = ?').get(msgMatch[1], user.id);
          if (!conv) return sendJson(res, 404, { error: '会话不存在' });
          if(conv.class_id&&!A.isClassTeacher(db,conv.class_id,user.id))return sendJson(res,403,{error:'无权访问该班级会话'});
          const repliesOnly = url.searchParams.get('replies') === '1';
          const cursor = Number(url.searchParams.get('after') || 0);
          if (!Number.isSafeInteger(cursor) || cursor<0) return sendJson(res,400,{error:'无效游标'});
          return sendJson(res,200,readChatHistory(db,bridge,user,[conv],cursor,{repliesOnly,single:true}));
        }
        if (req.method === 'POST' && msgMatch) {
          const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND teacher_id = ?').get(msgMatch[1], user.id);
          if (!conv) return sendJson(res, 404, { error: '会话不存在' });
          if(conv.class_id&&!A.isClassTeacher(db,conv.class_id,user.id))return sendJson(res,403,{error:'无权访问该班级会话'});
          const body = actorBody;
          const [status,data]=submitChatMessage(db,bridge,dispatcher,user,conv,String(body.content??''),body.attachments??[]);
          return sendJson(res,status,data);
        }
        const attMatch = /^\/api\/conversations\/([\w-]+)\/attachments$/.exec(path);
        if (req.method === 'POST' && attMatch) {
          const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND teacher_id = ?').get(attMatch[1], user.id);
          if (!conv) return sendJson(res, 404, { error: '会话不存在' });
          if(conv.class_id&&!A.isClassTeacher(db,conv.class_id,user.id))return sendJson(res,403,{error:'无权访问该班级会话'});
          if(conv.class_id===null&&bridge.generalId(user.id)===conv.id)return sendJson(res,400,{error:'普通会话不接收附件，请明确班级'});
          const body = actorBody;
          if(!body||typeof body.name!=='string'||!body.name.trim()||body.name.length>150||
            typeof body.contentBase64!=='string'||body.contentBase64.length>Math.ceil(8*1024*1024/3)*4||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(body.contentBase64)||body.contentBase64.length%4!==0)
            return sendJson(res,400,{error:'附件无效或超过 8 MiB'});
          const name=body.name;
          const data=Buffer.from(body.contentBase64,'base64');
          if(data.length>8*1024*1024||data.toString('base64')!==body.contentBase64)
            return sendJson(res,400,{error:'附件编码无效或超过 8 MiB'});
          const dir = join(uploadDir, conv.id);
          mkdirSync(dir, { recursive: true });
          const stored = `${randomUUID()}-${name.replace(/[^\w.一-龥-]/g, '_')}`;
          writeFileSync(join(dir, stored), data);
          const attachment = { id: randomUUID(), name, mime: body.mime ?? '', size: data.length, storedPath: join(dir, stored) };
          db.prepare('INSERT INTO messages (id, conversation_id, role, content, attachments, created_at) VALUES (?,?,?,?,?,?)')
            .run(randomUUID(), conv.id, 'user', '', JSON.stringify([attachment]), new Date().toISOString());
          return sendJson(res, 200, { attachment });
        }
        return sendJson(res, 404, { error: 'not found' });
      }

      // 静态文件（public/）
      const file = path === '/' ? 'student.html' : path.slice(1);
      if (req.method === 'GET' && /^[\w.-]+$/.test(file) && existsSync(join(PUBLIC_DIR, file))) {
        res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
        return res.end(readFileSync(join(PUBLIC_DIR, file)));
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof RequestError) {
        if (e.close) res.setHeader('connection','close');
        return sendJson(res,e.status,{error:e.message,...(e.code?{code:e.code}:{})});
      }
      if (e instanceof ToolError) return sendJson(res,e.code==='queue_full'?429:400,{error:e.message,code:e.code});
      return sendJson(res, 500, { error: '服务器内部错误' });
    }
  });
  return server;
}

// 直接运行时（node src/server.mjs）才启动监听；被 import 时只导出工厂。
import { openDb } from './db.mjs';
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const db = openDb(process.env.HS_DB_PATH ?? 'data/homework-studio.sqlite');
  const port = Number(process.env.HS_PORT ?? 8095);
  createAppServer({ db }).listen(port, '127.0.0.1', () => {
    console.log(`homework-studio 已启动：http://127.0.0.1:${port}/`);
  });
}
