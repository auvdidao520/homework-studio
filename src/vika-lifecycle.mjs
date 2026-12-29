import {randomUUID} from 'node:crypto';
// Shared read-only lifecycle classification, including migration-safe fallback
// for old/manual records. All timestamps are integer milliseconds.
export const DELIVERY_WINDOW_MS=5*60*1000;
export const DEFAULT_QUEUE_WAIT_MS=30*60*1000;
export const DEFAULT_QUEUE_CAPACITY=50;
const isTime=value=>Number.isSafeInteger(value)&&value>=0;
const oldCreated=row=>{
  const ms=Date.parse(row.created_at);
  return Number.isFinite(ms)?ms:0;
};
export function firstDeliveredAt(row){
  if(isTime(row.first_delivered_at))return row.first_delivered_at;
  // Conservative legacy fallback: a leased root/step may already have run.
  return (Number.isSafeInteger(row.lease_until)&&row.lease_until>0)||row.has_steps?oldCreated(row):null;
}
export function jobLifecycle(row,at=Date.now()){
  const first=firstDeliveredAt(row);
  const ownDeadline=first!==null?first+DELIVERY_WINDOW_MS:
    isTime(row.queue_expires_at)?row.queue_expires_at:oldCreated(row)+DELIVERY_WINDOW_MS;
  const deadline=isTime(row.legacy_deadline_at)?Math.min(ownDeadline,row.legacy_deadline_at):ownDeadline;
  if(row.terminal_state==='never_started'||row.terminal_state==='outcome_unknown')
    return {state:row.terminal_state,deadline:row.terminal_at??deadline,firstDeliveredAt:first};
  if(row.reply!==null&&row.reply!==undefined)return {state:'replied',deadline,firstDeliveredAt:first};
  const expired=at>=deadline;
  return {state:first===null?(expired?'never_started':'queued'):(expired?'outcome_unknown':'delivered'),
    deadline,firstDeliveredAt:first};
}
export const terminalState=state=>state==='never_started'||state==='outcome_unknown';
export function queueLimits(cfg={}){
  const queueWaitMs=cfg?.queueWaitMs===undefined?DEFAULT_QUEUE_WAIT_MS:cfg.queueWaitMs,
    queueCapacity=cfg?.queueCapacity===undefined?DEFAULT_QUEUE_CAPACITY:cfg.queueCapacity;
  if(!Number.isSafeInteger(queueWaitMs)||queueWaitMs<5*60*1000||queueWaitMs>60*60*1000)
    throw Error('Invalid Vika queue wait; expected 5–60 minutes');
  if(!Number.isSafeInteger(queueCapacity)||queueCapacity<1||queueCapacity>200)
    throw Error('Invalid Vika queue capacity; expected 1–200 outstanding roots');
  return {queueWaitMs,queueCapacity};
}

// Local cancellation prohibits further event delivery and business execution,
// but is not evidence that an already-delivered Core has stopped. Caller owns transaction.
export function stopLocally(db,row,at,text){
  if(row.reply!==null||row.local_stop_at!==null)return false;
  const life=jobLifecycle(row,at);
  const terminal=terminalState(life.state)?life.state:life.firstDeliveredAt===null?'never_started':null;
  db.prepare('UPDATE vika_jobs SET local_stop_at=?,terminal_state=COALESCE(terminal_state,?),terminal_at=COALESCE(terminal_at,?) WHERE id=?')
    .run(at,terminal,terminal?(terminalState(life.state)?life.deadline:at):null,row.id);
  db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)')
    .run(randomUUID(),row.conversation_id,'assistant',text,new Date(at).toISOString());
  return true;
}
