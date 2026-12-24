// Private HTTP transport for the protocol 0.2 connector. A deployment binds
// one restricted educational Core to ONE teacher and class; never trust IDs
// supplied by a runtime or the browser to select a principal.
import { timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { isClassTeacher } from './accounts.mjs';
import { parseDueAt } from './assign.mjs';
import { TOOL_DEFINITIONS } from './tools/definitions.mjs';

export function bridgeConfig(env) {
  const fields = [env.HS_VIKA_TOKEN, env.HS_VIKA_TEACHER, env.HS_VIKA_CLASS];
  if (!fields.some(Boolean)) return null;
  if (!/^[!-~]{32,512}$/.test(fields[0] || '') || !fields[1] || !fields[2]) throw Error('Incomplete HS_VIKA_* configuration');
  return { token: fields[0], teacher: fields[1], classroom: fields[2] };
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

export const DELIVERY_WINDOW_MS = 5 * 60 * 1000;

// Resolve the same publish scope as assign.publish; pass a nonempty explicit list
// back to that handler so a changed roster cannot silently broaden the operation.
function publication(db, teacher, classId, p) {
  if (p?.action !== 'publish') return null;
  if (typeof p.params.draftId!=='string') return null;
  const draft=db.prepare("SELECT id,title,status,updated_at FROM drafts WHERE id=? AND teacher_id=? AND class_id=?")
    .get(p.params.draftId ?? '',teacher,classId);
  if (!draft || draft.status!=='draft') return null;
  const items=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(draft.id);
  const variants=[...new Set(items.map(i=>i.variant_key))];
  const classroom=db.prepare('SELECT name FROM classes WHERE id=?').get(classId);
  const members=db.prepare('SELECT m.user_id,u.display_name FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? ORDER BY m.user_id').all(classId);
  if (!variants.length || !members.length) return null;
  const given=p.params.recipients;
  let targets;
  if (given===undefined) {
    if (variants.length!==1) return null;
    targets=members.map(m=>({studentId:m.user_id,variantKey:variants[0],support:{}}));
  } else {
    if (!Array.isArray(given)||!given.length) return null;
    targets=[];
    const seen=new Set();
    for (const r of given) {
      if (!r || typeof r.studentId!=='string' || seen.has(r.studentId) ||
          !members.some(m=>m.user_id===r.studentId) || !variants.includes(r.variantKey??'base')) return null;
      seen.add(r.studentId);
      targets.push({studentId:r.studentId,variantKey:r.variantKey??'base',support:r.support??{}});
    }
  }
  let dueAt;
  try { dueAt=parseDueAt(p.params.dueAt); } catch { return null; }
  const plan={draftId:draft.id,draftTitle:draft.title,className:classroom.name,dueAt,
    recipients:targets.map(r=>({...r,displayName:members.find(m=>m.user_id===r.studentId).display_name})),
    allClass:given===undefined};
  const confirmation=createHash('sha256').update(JSON.stringify({teacher,classId,draft,items,plan})).digest('hex');
  return {...plan,confirmation};
}

export function createBridge(db, cfg, { now=Date.now }={}) {
  let lastPoll = 0;
  const scope = (teacher, classroom) => !!cfg && teacher === cfg.teacher && classroom === cfg.classroom
    && isClassTeacher(db, classroom, teacher);
  const authorized = value => {
    if (!cfg || typeof value !== 'string') return false;
    const got = Buffer.from(value), expected = Buffer.from('Bearer ' + cfg.token);
    return got.length === expected.length && timingSafeEqual(got,expected);
  };
  const scopeSql = ' JOIN messages m ON m.id=j.id JOIN conversations c ON c.id=m.conversation_id WHERE c.teacher_id=? AND c.class_id=? ';
  const replyMessage = db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
  return {
    scope, authorized,
    queue(id) { db.prepare('INSERT INTO vika_jobs(id) VALUES(?)').run(id); return lastPoll!==0 && now()-lastPoll < 15000; },
    delivery(conv) {
      const cutoff=new Date(now()-DELIVERY_WINDOW_MS).toISOString();
      const active=scope(conv.teacher_id,conv.class_id);
      const rows=db.prepare('SELECT j.id,m.content,m.created_at,j.lease_until FROM vika_jobs j JOIN messages m ON m.id=j.id WHERE m.conversation_id=? AND j.reply IS NULL ORDER BY m.rowid').all(conv.id);
      return {
        pending:active && rows.some(r=>r.created_at>cutoff),
        expired:rows.filter(r=>!active||r.created_at<=cutoff).map(r=>({id:r.id,content:r.content,delivered:r.lease_until!==0})),
      };
    },
    publication(user,conv,p) {
      return scope(user.id,conv.class_id) ? publication(db,user.id,conv.class_id,p) : null;
    },
    handle(path, data) {
      if (!cfg || !scope(cfg.teacher,cfg.classroom)) return [403,{error:'未绑定有效教学身份'}];
      if (path === 'health') return [200,{ok:true}];
      if (path === 'poll') {
        lastPoll = now();
        const row = db.prepare('SELECT j.id,m.content,m.created_at,m.conversation_id,c.teacher_id FROM vika_jobs j'+scopeSql+
          ' AND j.reply IS NULL AND j.lease_until<=? AND m.created_at>? ORDER BY j.lease_until,m.rowid LIMIT 1').get(cfg.teacher,cfg.classroom,lastPoll,new Date(lastPoll-DELIVERY_WINDOW_MS).toISOString());
        if (!row) return [200,{event:null}];
        // No inbound ACK in 0.2. Stable id on every lease renewal allows Core deduplication.
        db.prepare('UPDATE vika_jobs SET lease_until=? WHERE id=?').run(lastPoll+60000,row.id);
        return [200,{event:{id:row.id,text:row.content,at:Date.parse(row.created_at),conversationId:row.conversation_id,teacherId:row.teacher_id}}];
      }
      if (path !== 'reply') return [404,{}];
      const {id, key, text} = data;
      if (typeof id!=='string' || typeof key!=='string' || !key.length || key.length>512 ||
          typeof text!=='string' || !text.trim() || text.length>65536) return [400,{error:'无效回执'}];
      const row=db.prepare('SELECT j.*,m.conversation_id FROM vika_jobs j'+scopeSql+' AND j.id=?').get(cfg.teacher,cfg.classroom,id);
      if (!row || !row.lease_until) return [404,{error:'非本接入的已投递请求'}];
      if (row.reply !== null) return row.delivery_key===key && row.reply===text ? [200,{message_id:row.reply_id}] : [409,{error:'回执不一致'}];
      const rid=randomUUID();
      db.exec('BEGIN IMMEDIATE');
      try {
        replyMessage.run(rid,row.conversation_id,'assistant',text,new Date().toISOString());
        db.prepare('UPDATE vika_jobs SET reply=?,delivery_key=?,reply_id=? WHERE id=?').run(text,key,rid,id);
        db.exec('COMMIT');
      } catch(e){ db.exec('ROLLBACK'); throw e; }
      return [200,{message_id:rid}];
    },
    confirm(user,conv,id,dispatcher,confirmation) {
      if (!scope(user.id,conv.class_id)) return [403,{}];
      const row=db.prepare('SELECT j.* FROM vika_jobs j'+scopeSql+' AND c.id=? AND j.reply_id=?').get(user.id,conv.class_id,conv.id,id);
      const p=row && proposal(row.reply);
      if (!p) return [404,{error:'没有可确认操作'}];
      if (row.applied === 'pending') return [409,{error:'上次操作结果待核对，请检查作业看板而不是重复执行'}];
      if (row.applied) return [200,{toolResult:JSON.parse(row.applied)}];
      // Resource IDs must also bind to this class (teacher may own several).
      if (p.params.draftId && !db.prepare('SELECT 1 FROM drafts WHERE id=? AND class_id=? AND teacher_id=?').get(p.params.draftId,conv.class_id,user.id)) return [403,{error:'草稿不属于本班'}];
      if (p.params.assignmentId && !db.prepare('SELECT 1 FROM assignments WHERE id=? AND class_id=?').get(p.params.assignmentId,conv.class_id)) return [403,{error:'作业不属于本班'}];
      let params=p.params;
      if (p.action==='publish') {
        const preview=publication(db,user.id,conv.class_id,p);
        if (!preview || preview.confirmation!==confirmation) return [409,{error:'发布范围已变更或无效，请刷新会话并重新确认'}];
        params={...params,recipients:preview.recipients.map(({displayName,...r})=>r)};
      }
      // The business handlers own their SQLite transactions. Reserve first;
      // after an interrupted commit never execute an ambiguous mutation twice.
      db.prepare("UPDATE vika_jobs SET applied='pending' WHERE id=?").run(row.id);
      let result;
      try { result=dispatcher.dispatch(user,p.tool,p.action,params,{classId:conv.class_id}); }
      catch(e) { if(e.code) db.prepare('UPDATE vika_jobs SET applied=NULL WHERE id=?').run(row.id); throw e; }
      db.prepare('UPDATE vika_jobs SET applied=? WHERE id=?').run(JSON.stringify(result),row.id);
      return [200,{toolResult:result}];
    },
  };
}
