// Private HTTP transport for the protocol 0.2 connector. A deployment binds
// one restricted educational Core to ONE teacher and class; never trust IDs
// supplied by a runtime or the browser to select a principal.
import { timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { isClassTeacher } from './accounts.mjs';
import { workflowCall, executeWorkflow, MAX_STEPS } from './vika-workflow.mjs';
import { ToolError } from './tools/dispatch.mjs';
import {publishableVariants} from './variants.mjs';
import { parseDueAt } from './assign.mjs';
import { TOOL_DEFINITIONS } from './tools/definitions.mjs';

export function bridgeConfig(env) {
  const fields = [env.HS_VIKA_TOKEN, env.HS_VIKA_TEACHER, env.HS_VIKA_CLASS];
  const auto=env.HS_VIKA_AUTO_DRAFT;
  if (auto!==undefined && !['','0','1'].includes(auto)) throw Error('HS_VIKA_AUTO_DRAFT must be 0 or 1');
  if (!fields.some(Boolean) && auto!=='1') return null;
  if (!/^[!-~]{32,512}$/.test(fields[0] || '') || !fields[1] || !fields[2]) throw Error('Incomplete HS_VIKA_* configuration');
  return { token: fields[0], teacher: fields[1], classroom: fields[2], autoDraft:auto==='1' };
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
  const draft=db.prepare("SELECT id,title,status,updated_at,quotas FROM drafts WHERE id=? AND teacher_id=? AND class_id=?")
    .get(p.params.draftId ?? '',teacher,classId);
  if (!draft || draft.status!=='draft') return null;
  const items=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(draft.id);
  const variants=[...new Set(items.map(i=>i.variant_key))];
  const valid=publishableVariants(items,JSON.parse(draft.quotas)).map(p=>p.variant);
  const named=variants.some(k=>k!=='base');
  const classroom=db.prepare('SELECT name FROM classes WHERE id=?').get(classId);
  const members=db.prepare('SELECT m.user_id,u.display_name FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? ORDER BY m.user_id').all(classId);
  if (!valid.length || !members.length) return null;
  const given=p.params.recipients;
  let targets;
  if (given===undefined) {
    if (variants.length!==1 || !valid.includes(variants[0])) return null;
    targets=members.map(m=>({studentId:m.user_id,variantKey:variants[0],support:{}}));
  } else {
    if (!Array.isArray(given)||!given.length) return null;
    targets=[];
    const seen=new Set();
    for (const r of given) {
      if (!r || typeof r.studentId!=='string' || seen.has(r.studentId) ||
          !members.some(m=>m.user_id===r.studentId) || (named&&typeof r.variantKey!=='string') || !valid.includes(r.variantKey??'base')) return null;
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

export function createBridge(db, cfg, { now=Date.now, dispatcher }={}) {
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
  const stepsFor=id=>db.prepare('SELECT * FROM vika_tool_steps WHERE job_id=? ORDER BY ordinal').all(id);
  const rootFor=id=>db.prepare('SELECT j.*,m.conversation_id,m.content,m.created_at,c.teacher_id,c.class_id FROM vika_jobs j'+scopeSql+' AND j.id=?').get(cfg.teacher,cfg.classroom,id);
  const cutoff=()=>new Date(now()-DELIVERY_WINDOW_MS).toISOString();
  function finish(row,eventId,key,text,input=text) {
    const rid=randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      replyMessage.run(rid,row.conversation_id,'assistant',text,new Date(now()).toISOString());
      db.prepare('UPDATE vika_jobs SET reply=?,delivery_key=?,reply_id=?,reply_event_id=?,reply_input=? WHERE id=?').run(text,key,rid,eventId,input,row.id);
      db.exec('COMMIT');
    } catch(e){db.exec('ROLLBACK');throw e;}
    return [200,{message_id:rid}];
  }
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
        // One in-flight root per bound teacher/class, including across browser
        // conversations. Otherwise a newer message may invalidate the Core's
        // freshness fence before its prior tool call has been answered.
        const next=db.prepare('SELECT j.id FROM vika_jobs j'+scopeSql+
          ' AND j.reply IS NULL AND m.created_at>? ORDER BY CASE WHEN j.lease_until<>0 THEN 0 ELSE 1 END,m.rowid LIMIT 1')
          .get(cfg.teacher,cfg.classroom,cutoff());
        if(!next) return [200,{event:null}];
        const row=rootFor(next.id);
        const latest=stepsFor(row.id).at(-1);
        if(latest && !cfg.autoDraft) {
          finish(row,latest.event_id,'disabled:'+latest.event_id,'工作台：已停用自动流程，不再发送工具结果；请检查作业看板。');
          return [200,{event:null}];
        }
        if(latest?.status==='pending') {
          // SQLite handler may have committed before process interruption; no
          // retry can prove it didn't. Close without inventing a result.
          return [200,{event:null}];
        }
        if(latest) {
          if(latest.lease_until>lastPoll) return [200,{event:null}];
          db.prepare('UPDATE vika_tool_steps SET lease_until=? WHERE event_id=?').run(lastPoll+60000,latest.event_id);
          return [200,{event:{id:latest.result_id,text:latest.result_json,at:latest.created_at,
            conversationId:row.conversation_id,teacherId:row.teacher_id,toolResult:true}}];
        }
        if(row.lease_until>lastPoll) return [200,{event:null}];
        db.prepare('UPDATE vika_jobs SET lease_until=? WHERE id=?').run(lastPoll+60000,row.id);
        return [200,{event:{id:row.id,text:row.content,at:Date.parse(row.created_at),
          conversationId:row.conversation_id,teacherId:row.teacher_id,automation:cfg.autoDraft===true}}];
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
      const steps=stepsFor(row.id);
      if(id!==(steps.at(-1)?.result_id??row.id)) return [409,{error:'请求已进入下一轮'}];
      const call=workflowCall(text);
      if(!call) return finish(row,id,key,text);
      if(row.created_at<=cutoff()||!cfg.autoDraft||!dispatcher||steps.length>=MAX_STEPS) {
        return finish(row,id,key,'工作台：自动工具流程已停用、超时或达到轮次上限；未执行此操作。',text);
      }
      const step={receipt:randomUUID(),resultId:randomUUID()};
      // A durable reservation precedes the business handler. If the process
      // dies after a draft commit, it is deliberately unknown, never retried.
      db.prepare("INSERT INTO vika_tool_steps(event_id,job_id,ordinal,delivery_key,call_json,status,receipt_id,result_id,created_at) VALUES(?,?,?,?,?,'pending',?,?,?)")
        .run(id,row.id,steps.length+1,key,text,step.receipt,step.resultId,now());
      let outcome;
      const tool=typeof call.tool==='string'&&call.tool.length<60?call.tool:'invalid';
      const action=typeof call.action==='string'&&call.action.length<60?call.action:'invalid';
      try {
        const actor=db.prepare("SELECT id,role FROM users WHERE id=? AND role='teacher'").get(cfg.teacher);
        const result=executeWorkflow(db,dispatcher,actor,cfg.classroom,steps,call);
        outcome={ok:true,result};
      } catch(e) {
        if(!(e instanceof ToolError)) throw e; // reserved pending, outcome unknown
        outcome={ok:false,error:e.code,message:String(e.message).slice(0,500)};
      }
      const result={type:'homework.tool_result',version:1,resultId:step.resultId,requestId:row.id,
        tool,action,...outcome};
      const messageId=randomUUID();
      db.exec('BEGIN IMMEDIATE');
      try {
        // The page sees the platform result itself, not a model's claim.
        replyMessage.run(messageId,row.conversation_id,'tool',
          JSON.stringify({tool,action,result:outcome.ok?outcome.result:{error:outcome.error,message:outcome.message}}),
          new Date(now()).toISOString());
        db.prepare("UPDATE vika_tool_steps SET status='done',result_json=?,result_message_id=? WHERE event_id=?")
          .run(JSON.stringify(result),messageId,id);
        db.exec('COMMIT');
      } catch(e){db.exec('ROLLBACK');throw e;}
      return [200,{message_id:step.receipt}];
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
