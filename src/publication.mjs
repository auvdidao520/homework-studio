// Shared, read-only publication snapshot for both teacher UI and connector proposals.
import {createHash,randomUUID} from 'node:crypto';
import {isClassTeacher} from './accounts.mjs';
import {parseDueAt,publicationRoster} from './assign.mjs';
import {validateFrozenDraftItems} from './build.mjs';
import {publishableVariants} from './variants.mjs';
import {draftScopeIssue} from './criteria.mjs';
import {personalDraftBinding,restrictDraftRoster} from './draft-recipient-scope.mjs';

// Resolve the same publish scope as assign.publish; pass a nonempty explicit list
// back to that handler so a changed roster cannot silently broaden the operation.
export function publicationPreview(db,teacher,classId,params) {
  if (typeof params?.draftId!=='string'||!isClassTeacher(db,classId,teacher)) return null;
  const draft=db.prepare("SELECT id,title,status,updated_at,revision,quotas,unit,criteria_version_id,class_id,teacher_id FROM drafts WHERE id=? AND teacher_id=? AND class_id=?")
    .get(params.draftId ?? '',teacher,classId);
  if (!draft || draft.status!=='draft') return null;
  const items=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(draft.id);
  if(draftScopeIssue(db,draft,items,teacher))return null;
  const variants=[...new Set(items.map(i=>i.variant_key))];
  const quotas=JSON.parse(draft.quotas);
  if(validateFrozenDraftItems(items,quotas).length) return null;
  const complete=new Map(publishableVariants(items,quotas).map(p=>[p.variant,p.count]));
  const valid=[...complete.keys()];
  const named=variants.some(k=>k!=='base');
  const classroom=db.prepare('SELECT name FROM classes WHERE id=?').get(classId);
  let members,personal;
  try{personal=personalDraftBinding(db,draft);members=restrictDraftRoster(db,draft,publicationRoster(db,classId));}catch{return null;}
  if (!valid.length || !members.length) return null;
  const given=params.recipients;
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
  try { dueAt=parseDueAt(params.dueAt); } catch { return null; }
  const plan={draftId:draft.id,draftTitle:draft.title,className:classroom.name,dueAt,
    recipients:targets.map(r=>{const member=members.find(m=>m.user_id===r.studentId);return {...r,displayName:member.display_name,username:member.username,
      itemCount:complete.get(r.variantKey)};}),
    allClass:given===undefined&&!personal};
  const confirmation=createHash('sha256').update(JSON.stringify({teacher,classId,draft,items,members,plan})).digest('hex');
  return {...plan,confirmation};
}

export function publicationRecipients(preview) {
  return preview.recipients.map(({studentId,variantKey,support})=>({studentId,variantKey,support}));
}

// The graphical workflow always uses explicit selection. Keep the older
// single-variant no-list API/CLI behavior separate; never silently discard a
// supplied list or let a missing variant default to base on the GUI path.
export function guiPublicationParams(draftId,body) {
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['recipients','dueAt','confirmation'].includes(k))||!Array.isArray(body.recipients)||!body.recipients.length||
    (body.dueAt!==undefined&&typeof body.dueAt!=='string')) return null;
  const recipients=[];
  for(const r of body.recipients) {
    if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['studentId','variantKey','support'].includes(k))||
      typeof r.studentId!=='string'||!r.studentId||typeof r.variantKey!=='string'||!r.variantKey||
      !r.support||typeof r.support!=='object'||Array.isArray(r.support)||
      Object.keys(r.support).some(k=>k!=='hints')||typeof r.support.hints!=='boolean') return null;
    recipients.push({studentId:r.studentId,variantKey:r.variantKey,support:{hints:r.support.hints}});
  }
  return {draftId,dueAt:body.dueAt,recipients};
}


// GUI preview is a short-lived, one-use capability scoped to the authenticated
// teacher and draft. It is deliberately held in memory: a service restart
// invalidates outstanding previews rather than reusing a stale confirmation.
export function createPublicationTickets({now=Date.now,ttl=300000,max=1024}={}) {
  const tickets=new Map();
  const key=(teacher,draft)=>JSON.stringify([teacher,draft]);
  return {
    issue(teacher,draft,preview) {
      const at=now();
      for(const [k,v] of tickets) if(v.expires<=at) tickets.delete(k);
      const k=key(teacher,draft);
      tickets.delete(k);
      while(tickets.size>=max) tickets.delete(tickets.keys().next().value);
      const token=randomUUID();
      tickets.set(k,{token,hash:preview.confirmation,expires:at+ttl});
      return {...preview,confirmation:token};
    },
    cancel(teacher,draft,token) {
      const k=key(teacher,draft);
      if(tickets.get(k)?.token===token) tickets.delete(k);
    },
    consume(teacher,draft,token,preview) {
      const k=key(teacher,draft),ticket=tickets.get(k);
      if(!ticket||ticket.token!==token) return false;
      // Even on a stale snapshot or subsequent dispatch failure, the old
      // confirmation is consumed; the teacher must explicitly preview again.
      tickets.delete(k);
      return ticket.expires>now()&&ticket.hash===preview?.confirmation;
    }
  };
}
