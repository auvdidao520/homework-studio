import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {setQuotas} from '../src/config.mjs';
import {createAppServer} from '../src/server.mjs';
import {createPublicationTickets} from '../src/publication.mjs';

test('preview tickets are scoped, cancellable, one-use, expire, and cannot cancel a replacement',()=>{
  let now=1000;
  const store=createPublicationTickets({now:()=>now,ttl:100});
  const preview={confirmation:'snapshot'};
  const a=store.issue('teacher','draft',preview);
  assert.equal(store.consume('other','draft',a.confirmation,preview),false);
  assert.equal(store.consume('teacher','other',a.confirmation,preview),false);
  const b=store.issue('teacher','draft',preview);
  store.cancel('teacher','draft',a.confirmation);
  assert.equal(store.consume('teacher','draft',b.confirmation,preview),true);
  assert.equal(store.consume('teacher','draft',b.confirmation,preview),false);
  const c=store.issue('teacher','draft',preview);store.cancel('teacher','draft',c.confirmation);
  assert.equal(store.consume('teacher','draft',c.confirmation,preview),false);
  const d=store.issue('teacher','draft',preview);
  assert.equal(store.consume('teacher','draft',d.confirmation,{confirmation:'changed'}),false);
  assert.equal(store.consume('teacher','draft',d.confirmation,preview),false);
  const e=store.issue('teacher','draft',preview);now+=100;
  assert.equal(store.consume('teacher','draft',e.confirmation,preview),false);
});

test('teacher selects exact A/B/C students, snapshot confirmation and cancellation; student API isolates papers and support',async(t)=>{
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'});
  const other=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
  const cls=A.createClass(db,teacher.id,'Class'),separate=A.createClass(db,teacher.id,'Separate');
  const [one,two,three,unselected]=A.importStudents(db,teacher.id,cls.id,Array.from({length:4},(_,i)=>({username:'s'+i,displayName:'Student '+i,password:'pw'})));
  const [foreign]=A.importStudents(db,teacher.id,separate.id,[{username:'foreign',displayName:'Foreign',password:'pw'}]);
  setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
  const dispatcher=createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
  const items=Array.from({length:12},(_,i)=>({prompt:'Q'+i,itemType:'解答',difficulty:'基础',hint:'Hint '+i,variantKey:i<6?'base':i<8?'A':i<10?'B':'C'}));
  const draft=dispatcher.dispatch(teacher,'homework_build','save_draft',{title:'Tiered draft',items},{classId:cls.id}).draftId;
  const server=createAppServer({db});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  async function api(path,body,auth=''){
    const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:r.status,...await r.json()};
  }
  const login=async username=>(await api('/api/login',{username,password:'pw'})).token;
  const auth=await login('teacher'), otherToken=await login('other'), studentToken=await login('s0');
  const path='/api/teacher/drafts/'+draft;
  const options=await api(path,undefined,auth);
  assert.deepEqual(options.publishableVariants.map(v=>[v.variant,v.count]),[['A',8],['B',8],['C',8]]);
  const recipients=[
    {studentId:one.id,variantKey:'A',support:{hints:true}},
    {studentId:two.id,variantKey:'B',support:{hints:false}},
    {studentId:three.id,variantKey:'C',support:{hints:true}},
  ];
  const preview=body=>api(path+'/preview-publish',body,auth);
  const confirm=body=>api(path+'/publish-confirmed',body,auth);
  const cancel=confirmation=>api(path+'/cancel-publish',{confirmation},auth);
  const count=()=>db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draft).n;
  assert.equal((await preview({recipients:[]})).status,400);
  assert.equal((await preview({recipients:[{...recipients[0],studentId:foreign.id}]})).status,400);
  assert.equal((await preview({recipients:[{...recipients[0],variantKey:'base'}]})).status,400);
  assert.equal((await preview({recipients:[{...recipients[0],variantKey:undefined}]})).status,400);
  assert.equal((await preview({recipients:[recipients[0],recipients[0]]})).status,400);
  assert.equal((await preview({recipients:[{...recipients[0],support:{arbitrary:true}}]})).status,400);
  assert.equal((await preview({recipients,dueAt:'not a date'})).status,400);
  assert.equal((await api(path+'/preview-publish',{recipients},otherToken)).status,403);
  assert.equal((await api(path+'/preview-publish',{recipients},studentToken)).status,403);
  assert.equal((await api(path+'/publish',{recipients:[]},auth)).status,400);
  assert.equal((await confirm({recipients})).status,409);
  let p=(await preview({recipients})).preview;
  assert.deepEqual(p.recipients.map(r=>[r.displayName,r.variantKey,r.itemCount,r.support.hints]),
    [['Student 0','A',8,true],['Student 1','B',8,false],['Student 2','C',8,true]]);
  assert.equal(count(),0);
  await cancel(p.confirmation);
  assert.equal((await confirm({recipients,confirmation:p.confirmation})).status,409);
  p=(await preview({recipients})).preview;
  A.importStudents(db,teacher.id,cls.id,[{username:'new',displayName:'New',password:'pw'}]);
  assert.equal((await confirm({recipients,confirmation:p.confirmation})).status,409);
  assert.equal(count(),0);
  p=(await preview({recipients})).preview;
  assert.equal((await confirm({recipients:recipients.slice(0,2),confirmation:p.confirmation})).status,409);
  assert.equal(count(),0);
  p=(await preview({recipients})).preview;
  const pub=await confirm({recipients,confirmation:p.confirmation});
  assert.equal(pub.status,200);assert.equal(pub.recipientCount,3);assert.equal(count(),1);
  assert.equal((await confirm({recipients,confirmation:p.confirmation})).status,409);
  const assignment=pub.assignmentId;
  const notices=db.prepare("SELECT user_id FROM notifications WHERE assignment_id=? AND type='assignment_published'").all(assignment).map(r=>r.user_id).sort();
  assert.deepEqual(notices,[one.id,two.id,three.id].sort());
  const papers=[];
  for(let i=0;i<3;i++){
    const tok=await login('s'+i);
    const paper=await api('/api/student/assignments/'+assignment,undefined,tok);
    assert.equal(paper.status,200);assert.equal(paper.variantKey,['A','B','C'][i]);assert.equal(paper.items.length,8);
    assert.deepEqual(paper.items.map(x=>x.prompt),['Q0','Q1','Q2','Q3','Q4','Q5','Q'+(6+i*2),'Q'+(7+i*2)]);
    assert.equal(paper.items.every(x=>!!x.hint),i!==1);
    papers.push(paper);
  }
  const omitted=await login('s3');
  assert.equal((await api('/api/student/assignments',undefined,omitted)).assignments.length,0);
  const denied=await api('/api/student/assignments/'+assignment,undefined,omitted);
  assert.equal(denied.status,400); // existing student endpoint maps ToolError to HTTP 400
  assert.match(denied.error,/未分发/);assert.equal(denied.items,undefined);
  const otherItem=papers[2].items.at(-1).id;
  assert.equal((await api('/api/student/assignments/'+assignment+'/submit',{answers:{[otherItem]:'x'}},studentToken)).status,400);
});
