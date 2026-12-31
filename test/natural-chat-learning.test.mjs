import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {bridgeConfig,createBridge} from '../src/vika.mjs';
import {learningRank} from '../src/learning-rank.mjs';
const token='synthetic-natural-chat-token-for-tests-only';
const invocation=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params});
async function fixture(t,agentChat=false,directPublish=false){
 const db=openDb(':memory:');const teacher=A.createUser(db,{role:'teacher',username:'owner',displayName:'Owner',password:'pw'}),stranger=A.createUser(db,{role:'teacher',username:'stranger',displayName:'Stranger',password:'pw'});
 const a=A.createClass(db,teacher.id,'算法训练一班'),b=A.createClass(db,teacher.id,'算法训练二班'),x=A.createClass(db,stranger.id,'外部实验班');
 const students=['低甲','低乙','高丙','缺证据'].map((displayName,i)=>A.createUser(db,{role:'student',username:'student-'+i,displayName,password:'pw'}));
 const outside=A.createUser(db,{role:'student',username:'outside-student',displayName:'外班不可见',password:'pw'});
 students.forEach(s=>A.addExistingStudent(db,teacher.id,a.id,s.id));A.addExistingStudent(db,teacher.id,b.id,students[0].id);A.addExistingStudent(db,stranger.id,x.id,outside.id);
 const at=new Date(Date.now()-60000).toISOString();
 db.prepare("INSERT INTO goals(id,unit,name,kind,created_at) VALUES('g','unit','循环次数','observation',?)").run(at);
 function paper(id,cls,owner,stu,verdict){
   db.prepare('INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)').run(id,cls.id,owner.id,id,'unit',at,at);
   db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id) VALUES(?,?,1,?,'解答','基础','g')").run(id+'i',id,id+' prompt');
   db.prepare('INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)').run(id+'r',id,stu.id);
   db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,'initial',?)").run(id+'s',id,stu.id,at);
   db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run(id+'a',id+'s',id+'i','SECRET RAW ANSWER '+stu.username,at);
   if(verdict)db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run(id+'j',id+'a',verdict,at);
 }
 paper('a1',a,teacher,students[0],'wrong');paper('a2',a,teacher,students[1],'wrong');paper('a3',a,teacher,students[2],'correct');paper('a4',a,teacher,students[3],'partial');
 paper('b1',b,teacher,students[0],'correct');paper('x1',x,stranger,outside,'correct');
 const cfg={token,teacher:teacher.id,classroom:a.id,classrooms:[a.id,b.id],classScopeMode:'synthetic-demo',autoDraft:true,personalLearning:true,generalChat:true,agentChat,directPublish};
 const app=createAppServer({db,vika:cfg});await new Promise(r=>app.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.address().port;
 t.after(async()=>{app.closeAllConnections();await new Promise(r=>app.close(r));db.close()});
 const api=async(path,auth,body)=>{const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+auth}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()}};
 const auth=(await api('/api/login',null,{username:'owner',password:'pw'})).data.token,other=(await api('/api/login',null,{username:'stranger',password:'pw'})).data.token,student=(await api('/api/login',null,{username:'student-0',password:'pw'})).data.token;
 const resolve=(content,user=auth)=>api('/api/teacher/chat/resolve',user,{content});
 const send=(content,classId,user=auth)=>api('/api/teacher/chat/messages',user,{content,classId});
 const poll=async()=> (await api('/api/vika/poll',token,{})).data.event;
 const reply=(id,text)=>api('/api/vika/reply',token,{id,key:'key-'+id,text});
 const count=tables=>tables.map(t=>db.prepare('SELECT count(*) n FROM '+t).get().n);
 return {base,db,teacher,stranger,a,b,x,students,auth,other,student,api,resolve,send,poll,reply,count,cfg};
}
test('named learning ranking is limited, comparable, scoped, and uses same mastery evidence without raw answers',async t=>{
 const f=await fixture(t);const baseline=f.count(['assignments','drafts','submissions','judgments']);
 const r=learningRank(f.db,f.teacher,f.a.id,{limit:1});
 assert.equal(r.status,'ok');assert.equal(r.studentCount,4);assert.equal(r.assessedCount,3);assert.equal(r.insufficientCount,1);assert.equal(r.lowestTieCount,2);assert.equal(r.returnedCount,1);assert.equal(r.students[0].score,0);assert.equal(r.students[0].preliminaryGoalCount,1);assert.equal(r.students[0].weakGoals[0].goal,'循环次数');
 const s=JSON.stringify(r);for(const bad of ['SECRET RAW ANSWER','student-','外班不可见',f.students[0].id])assert.ok(!s.includes(bad),bad);
 assert.equal(learningRank(f.db,f.teacher,f.a.id,{studentName:'低甲'}).student.weakGoals[0].score,0);
 assert.equal(learningRank(f.db,f.teacher,f.b.id,{studentName:'低甲'}).student.weakGoals[0].score,20);
 assert.throws(()=>learningRank(f.db,f.teacher,f.x.id,{}),e=>e.code==='forbidden');
 assert.throws(()=>learningRank(f.db,f.teacher,f.a.id,{classId:f.b.id}),e=>e.code==='invalid_params');
 assert.equal(learningRank(f.db,f.teacher,f.a.id,{studentName:'外班不可见'}).status,'not_found');
 assert.deepEqual(f.count(['assignments','drafts','submissions','judgments']),baseline);
});
test('general text, recent class inference, independent class evidence, scope refusal and no mutation',async t=>{
 const f=await fixture(t);const before=f.count(['assignments','drafts','submissions','judgments']);
 assert.equal((await f.resolve('你好老吴')).data.status,'general');
 assert.equal((await f.resolve('这个班谁最菜')).data.status,'needs_class');
 assert.equal((await f.send('你好老吴',f.a.id)).status,400);
 const chat=await f.send('你好老吴',null);assert.equal(chat.status,202);assert.equal(chat.data.classId,null);assert.equal(chat.data.scope,'general');
 const event=await f.poll();assert.equal(event.id,chat.data.messageId);assert.equal(event.automation,false);assert.match(event.text,/没有班级业务范围/);
 const b=await f.send('算法训练一班：谁的掌握度最低？',f.a.id);assert.equal(b.status,202);
 assert.equal(await f.poll(),null); // no overtaking active general root
 const fake=await f.reply(event.id,invocation('homework_check','learning_rank',{}));assert.equal(fake.status,200);
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vika_tool_steps').get().n,0);
 const be=await f.poll();assert.equal(be.id,b.data.messageId);assert.match(be.text,/learning_rank/);
 const ret=await f.reply(be.id,invocation('homework_check','learning_rank',{limit:5}));assert.equal(ret.status,200);
 const result=await f.poll();const data=JSON.parse(result.text);assert.equal(data.ok,true);assert.equal(data.result.lowestTieCount,2);assert.ok(!result.text.includes('SECRET RAW ANSWER'));assert.ok(!result.text.includes('外班不可见'));
 const finished=await f.reply(result.id,'最低两位并列，均为初步判断。');assert.equal(finished.status,200);
 const follow=(await f.resolve('你觉得这个班谁最菜？')).data;assert.equal(follow.status,'resolved');assert.equal(follow.classId,f.a.id);assert.equal(follow.inferred,true);
 assert.equal((await f.resolve('请分析算法训练二班的学情')).data.classId,f.b.id);
 assert.equal((await f.resolve('一班和二班谁最菜')).data.status,'ambiguous');
 assert.equal((await f.resolve('你今天好吗')).data.status,'general');
 assert.notEqual((await f.resolve('发布')).data.status,'general');
 const history=(await f.api('/api/teacher/chat/messages?after=0',f.auth)).data;assert.ok(history.messages.some(m=>m.scope==='general'&&m.classId===null));assert.ok(history.messages.some(m=>m.scope==='class'&&m.classId===f.a.id));assert.ok(history.messages.filter(m=>m.scope==='general').every(m=>!m.proposal));
 const local=await f.send('你好',null,f.other);assert.equal(local.status,200);assert.equal(local.data.routed,'stored');assert.equal(await f.poll(),null);
 const otherHistory=(await f.api('/api/teacher/chat/messages?after=0',f.other)).data;assert.equal(otherHistory.messages.length,1);assert.ok(otherHistory.messages.every(m=>m.classId===null));
 assert.equal((await f.send('你好',null,f.student)).status,403);
 assert.deepEqual(f.count(['assignments','drafts','submissions','judgments']),before);
});
test('personal config requires explicit synthetic allowlist and defaults closed',()=>{
 const base={HS_VIKA_TOKEN:token,HS_VIKA_TEACHER:'teacher',HS_VIKA_CLASS:'a'};
 assert.throws(()=>bridgeConfig({...base,HS_VIKA_PERSONAL_LEARNING:'1'}),/synthetic-demo/);
 const c=bridgeConfig({...base,HS_VIKA_CLASSES:'["a"]',HS_VIKA_CLASS_SCOPE_MODE:'synthetic-demo',HS_VIKA_PERSONAL_LEARNING:'1',HS_VIKA_GENERAL_CHAT:'1'});assert.equal(c.personalLearning,true);assert.equal(c.generalChat,true);
 assert.equal(bridgeConfig(base).personalLearning,false);
});

test('natural practice clarification, negative and permission discussion, exact named query cannot widen',async t=>{
 const f=await fixture(t);const base=f.count(['assignments','drafts','submissions','judgments']);
 assert.equal((await f.resolve('生成新的练习')).data.status,'needs_class');
 assert.equal((await f.resolve('出3题')).data.status,'needs_class');
 assert.equal((await f.resolve('出10道题')).data.status,'needs_class');
 const scoped=(await f.resolve('二班')).data;assert.equal(scoped.status,'resolved');assert.equal(scoped.classId,f.b.id);
 const practice=await f.send('生成新的练习',scoped.classId);assert.equal(practice.status,202);const pe=await f.poll();assert.equal(pe.id,practice.data.messageId);assert.match(pe.text,/生成新的练习/);assert.ok(!pe.text.includes('本轮已授权当前合成班级的必要个人'));
 await f.reply(pe.id,'请补充练习主题');
 async function run(content,params){
   const sent=await f.send(content,f.a.id);assert.equal(sent.status,202);const event=await f.poll();assert.equal(event.id,sent.data.messageId);
   const r=await f.reply(event.id,invocation('homework_check','learning_rank',params));assert.equal(r.status,200);return {event,next:await f.poll(),sent};
 }
 for(const msg of ['算法训练一班：不要查看学生成绩','算法训练一班：为什么不要查询学生学情','算法训练一班：查询不存在同学的学情','算法训练一班：低甲的成绩我已经知道了，不用查','算法训练一班：低甲的成绩不要告诉我','算法训练一班：低甲的成绩先不讨论','算法训练一班：低甲的成绩']){
   const r=await run(msg,{});assert.equal(r.next,null,msg);assert.ok(!r.event.text.includes('本轮已授权当前合成班级的必要个人'));assert.equal(f.db.prepare('SELECT COUNT(*) n FROM vika_tool_steps WHERE job_id=?').get(r.sent.data.messageId).n,0);
 }
 const bad=await run('算法训练一班：查看低甲的学情',{studentName:'高丙'});assert.equal(bad.next,null);
 const exact=await run('算法训练一班：查看低甲的学情',{});assert.ok(exact.next);const result=JSON.parse(exact.next.text);assert.equal(result.ok,true);assert.equal(result.result.mode,'student');assert.equal(result.result.student.displayName,'低甲');assert.ok(!exact.next.text.includes('低乙'));assert.ok(!exact.next.text.includes('高丙'));
 await f.reply(exact.next.id,'已查询这一位学生。');
 const noBlast=await run('算法训练一班：谁最菜？',{studentName:'高丙'});assert.equal(noBlast.next,null);
 assert.deepEqual(f.count(['assignments','drafts','submissions','judgments']),base);
});

test('latest same-paper fallback separates different variants, rejects incomplete latest rounds and never exports answers',t=>{
 const db=openDb(':memory:');t.after(()=>db.close());
 const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'}),cls=A.createClass(db,teacher.id,'算法训练一班');
 const students=['甲低','甲高','乙低','乙高','未交'].map((displayName,i)=>A.createUser(db,{role:'student',username:'s'+i,displayName,password:'pw'}));students.forEach(s=>A.addExistingStudent(db,teacher.id,cls.id,s.id));
 const at=new Date(Date.now()-60000).toISOString();
 for(const [goal,name] of [['ga','数组'],['gb','图遍历']])db.prepare("INSERT INTO goals(id,unit,name,kind,created_at) VALUES(?,'unit',?,'observation',?)").run(goal,name,at);
 db.prepare("INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES('a',?,?,'Latest paper','unit',?,?)").run(cls.id,teacher.id,at,at);
 for(const [variant,goal] of [['A','ga'],['B','gb']])for(let i=0;i<3;i++)db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id,variant_key) VALUES(?,'a',?,?,'解答','基础',?,?)").run(variant+i,i+1,variant+' prompt '+i,goal,variant);
 const patterns=[['wrong','wrong','wrong'],['correct','correct','correct'],['partial','partial','partial'],['correct','correct','wrong']];
 for(let i=0;i<students.length;i++){
   const v=i<2?'A':'B';db.prepare("INSERT INTO assignment_recipients(id,assignment_id,student_id,variant_key) VALUES(?,'a',?,?)").run('r'+i,students[i].id,v);
   if(i===4)continue;
   db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,'a',?,'initial',?)").run('s'+i,students[i].id,at);
   for(let j=0;j<3;j++){
     db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run('ans'+i+j,'s'+i,v+j,'PRIVATE ORIGINAL '+i+j,at);
     db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run('judge'+i+j,'ans'+i+j,patterns[i][j],at);
   }
 }
 const r=learningRank(db,teacher,cls.id,{limit:5});assert.equal(r.status,'insufficient_comparable_evidence');const recent=r.recentPerformance;
 assert.equal(recent.basis,'latest_same_paper_performance');assert.equal(recent.mode,'paper_groups');assert.equal(recent.assessedCount,4);assert.equal(recent.insufficientCount,1);assert.equal(recent.groups.length,2);
 assert.deepEqual(recent.groups.map(g=>[g.variant,g.students[0].displayName,g.students[0].score]),[['A','甲低',0],['B','乙低',50]]);
 assert.ok(recent.groups.every(g=>g.students.length<=2));assert.ok(!JSON.stringify(r).includes('PRIVATE ORIGINAL'));
 const named=learningRank(db,teacher,cls.id,{studentName:'乙低'});assert.equal(named.status,'insufficient_evidence');assert.equal(named.recentPerformance.student.displayName,'乙低');assert.equal(named.recentPerformance.student.score,50);assert.ok(!JSON.stringify(named).includes('乙高'));
 // Empty and unjudged answers do not count as wrong, even if another item is judged.
 db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES('missing-sub','a',?,'initial',?)").run(students[4].id,at);
 for(let i=0;i<3;i++)db.prepare("INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,'missing-sub',?,?,?)").run('missing-a'+i,'B'+i,i===0?'':'not judged',at);
 db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES('missing-j','missing-a2','teacher','wrong',?)").run(at);
 const missing=learningRank(db,teacher,cls.id,{limit:5}).recentPerformance;assert.equal(missing.assessedCount,4);assert.equal(missing.insufficientCount,1);

 // A latest sparse revision must not be supplemented from the initial answer.
 const later=new Date().toISOString();db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES('rev','a',?,'revision',?)").run(students[0].id,later);
 db.prepare("INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES('rev-answer','rev','A0','revision text',?)").run(later);
 db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES('rev-judge','rev-answer','teacher','correct',?)").run(later);
 const next=learningRank(db,teacher,cls.id,{limit:5}).recentPerformance;assert.equal(next.assessedCount,3);assert.equal(next.groups.length,1);assert.equal(next.groups[0].variant,'B');assert.equal(next.omittedGroupCount,1);
});

test('unified agent decides class for ordinary follow-up and cannot cross scope or auto-publish',async t=>{
 const f=await fixture(t,true),baseline=f.count(['assignments','drafts','submissions','judgments']);
 const call=(classId,tool='homework_check',action='learning_rank',params={})=>JSON.stringify({type:'homework.tool_call',version:1,classId,tool,action,params});
 const send=async text=>{const r=await f.send(text,null);assert.equal(r.status,202);const e=await f.poll();assert.equal(e.id,r.data.messageId);assert.equal(e.automation,true);assert.match(e.text,/服从当前认证教师/);assert.ok(e.text.includes(f.a.id));assert.ok(e.text.includes(f.b.id));assert.ok(!e.text.includes(f.x.id));return e};
 assert.equal((await f.resolve('你可以自己判断')).data.status,'general');
 let e=await send('你可以自己判断');await f.reply(e.id,'请问是哪个班？');
 e=await send('行，那你判断一下吧');assert.ok(e.text.includes('你可以自己判断'));await f.reply(e.id,call(f.a.id));
 let result=await f.poll(),r=JSON.parse(result.text);assert.equal(r.ok,true);assert.equal(r.classId,f.a.id);assert.equal(r.result.lowestTieCount,2);assert.ok(!result.text.includes('SECRET RAW ANSWER'));await f.reply(result.id,call(f.b.id));result=await f.poll();assert.equal(JSON.parse(result.text).ok,false);await f.reply(result.id,'只读查询完成');
 e=await send('班');await f.reply(e.id,call(f.x.id));result=await f.poll();r=JSON.parse(result.text);assert.equal(r.ok,false);assert.ok(!r.classId);await f.reply(result.id,'没有该班权限');
 e=await send('发布');await f.reply(e.id,JSON.stringify({tool:'homework_assign',action:'publish',params:{draftId:'unknown'}}));assert.equal(await f.poll(),null);
 e=await send('请查低甲');await f.reply(e.id,call(f.b.id,'homework_check','learning_rank',{studentName:'低甲'}));result=await f.poll();r=JSON.parse(result.text);assert.equal(r.ok,true);assert.equal(r.classId,f.b.id);assert.equal(r.result.student.weakGoals[0].score,20);await f.reply(result.id,'查到了');
 const h=(await f.api('/api/teacher/chat/messages?after=0',f.auth)).data;assert.equal(h.agentChat,true);assert.ok(h.messages.some(m=>m.role==='tool'&&m.classId===f.a.id));assert.ok(h.messages.some(m=>m.role==='tool'&&m.classId===f.b.id));assert.ok(h.messages.every(m=>!m.proposal));
 assert.deepEqual(f.count(['assignments','drafts','submissions','judgments']),baseline);
});
test('persisted autonomous class binding survives mode disable and revoked class before result delivery',async t=>{
 for(const mode of ['agent','personal','scope']){
  const f=await fixture(t,true);const sent=await f.send('查一下',null),e=await f.poll();
  await f.reply(e.id,JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_check',action:'learning_rank',classId:f.b.id,params:{}}));
  const config=mode==='agent'?{...f.cfg,agentChat:false}:mode==='personal'?{...f.cfg,personalLearning:false}:{...f.cfg,classrooms:[f.a.id]};
  const restarted=createBridge(f.db,config);
  assert.equal(restarted.handle('poll',{})[1].event,null,mode);
  assert.ok(f.db.prepare('SELECT local_stop_at FROM vika_jobs WHERE id=?').get(sent.data.messageId).local_stop_at,mode);
  assert.equal(restarted.handle('poll',{})[1].event,null,mode);
 }
});
test('unified chat displays a real tiered publication preview and one teacher click publishes each own paper',async t=>{
 const f=await fixture(t,true),db=f.db,at=new Date().toISOString();
 db.prepare('INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)').run('latest',f.a.id,f.teacher.id,'latest','unit',at,at);
 for(let i=0;i<3;i++)db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id) VALUES(?,?,?,?,'解答','基础','g')").run('latest-i'+i,'latest',i+1,'old'+i);
 for(let i=0;i<4;i++){
  const stu=f.students[i];db.prepare('INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)').run('latest-r'+i,'latest',stu.id);
  if(i===3)continue;
  db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,'initial',?)").run('latest-s'+i,'latest',stu.id,at);
  for(let j=0;j<3;j++){let id='latest-answer'+i+'-'+j;db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run(id,'latest-s'+i,'latest-i'+j,'synthetic',at);const v=i===0?'wrong':i===2?'correct':j===0?'wrong':'correct';db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run(id+'-j',id,v,at);}
 }
 const items=['基础','中等','困难'].flatMap((difficulty,i)=>Array.from({length:8},(_,j)=>({prompt:'tier-'+i+'-'+j,itemType:'解答',difficulty,variantKey:['foundation','consolidation','challenge'][i],...(i===2?{examMethod:'推导'}:{})})));
 const made=await f.api('/api/teacher/drafts',f.auth,{classId:f.a.id,title:'three tiers',unit:'unit',items});assert.equal(made.status,200,JSON.stringify(made.data));const draftId=made.data.draftId;
 const baseline=f.count(['assignments','assignment_recipients','notifications']);
 async function offer(classId=f.a.id){
  const sent=await f.send('发出去，给学生',null);assert.equal(sent.status,202);
  const event=await f.poll();assert.equal(event.id,sent.data.messageId);assert.ok(event.text.includes(draftId));
  const r=await f.reply(event.id,JSON.stringify({tool:'homework_assign',action:'publish',classId,params:{draftId}}));assert.equal(r.status,200);
  const h=(await f.api('/api/teacher/chat/messages?after=0',f.auth)).data;
  return h.messages.find(m=>m.id===r.data.message_id);
 }
 const wrong=await offer(f.b.id);assert.equal(wrong.proposal,null);
 let m=await offer();assert.equal(m.proposal.action,'publish');assert.equal(m.classId,f.a.id);assert.equal(m.publication.recipients.length,4);assert.equal(m.publication.insufficientEvidenceCount,1);
 const byStudent=Object.fromEntries(m.publication.recipients.map(r=>[r.studentId,r.variantKey]));
 assert.deepEqual(f.students.map(s=>byStudent[s.id]),['foundation','consolidation','challenge','foundation']);
 assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),baseline);
 const url='/api/conversations/'+m.conversationId+'/confirm/'+m.id;
 assert.equal((await f.api(url,f.other,{confirmation:m.publication.confirmation})).status,404);
 assert.equal((await f.api(url,f.auth,{confirmation:'forged'})).status,409);
 db.prepare("UPDATE drafts SET title='title revised' WHERE id=?").run(draftId);
 assert.equal((await f.api(url,f.auth,{confirmation:m.publication.confirmation})).status,409);
 assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),baseline);
 m=await offer();const url2='/api/conversations/'+m.conversationId+'/confirm/'+m.id;
 const done=await f.api(url2,f.auth,{confirmation:m.publication.confirmation});assert.equal(done.status,200,JSON.stringify(done));assert.equal(done.data.toolResult.recipientCount,4);assert.equal(done.data.artifact.assignmentId,done.data.toolResult.assignmentId);
 const assignmentId=done.data.toolResult.assignmentId;
 for(let i=0;i<4;i++){
  const auth=(await f.api('/api/login',null,{username:'student-'+i,password:'pw'})).data.token;
  const detail=await f.api('/api/student/assignments/'+assignmentId,auth);
  assert.equal(detail.status,200,JSON.stringify(detail));assert.equal(detail.data.items.length,8);
  assert.ok(detail.data.items.every(x=>x.prompt.startsWith('tier-'+[0,1,2,0][i]+'-')));
 }
 const out=(await f.api('/api/login',null,{username:'outside-student',password:'pw'})).data.token;
 assert.notEqual((await f.api('/api/student/assignments/'+assignmentId,out)).status,200);
 const after=f.count(['assignments','assignment_recipients','notifications']);
 assert.equal((await f.api(url2,f.auth,{confirmation:m.publication.confirmation})).status,200);
 assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),after);
 const h=(await f.api('/api/teacher/chat/messages?after=0',f.auth)).data.messages.find(x=>x.id===m.id);
 assert.equal(h.applied,true);assert.equal(h.artifact.assignmentId,assignmentId);
});

test('explicit synthetic direct publication uses two ordered tiers and actual student papers without confirmation',async t=>{
 const f=await fixture(t,true,true),db=f.db,at=new Date().toISOString();
 db.prepare('INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)').run('direct-source',f.a.id,f.teacher.id,'source','unit',at,at);
 for(let i=0;i<3;i++)db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id) VALUES(?,?,?,?,'解答','基础','g')").run('direct-i'+i,'direct-source',i+1,'old'+i);
 for(let i=0;i<4;i++){
  const stu=f.students[i];db.prepare('INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)').run('direct-r'+i,'direct-source',stu.id);
  if(i===3)continue;
  db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,'initial',?)").run('direct-s'+i,'direct-source',stu.id,at);
  for(let j=0;j<3;j++){let id='direct-answer'+i+'-'+j;db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run(id,'direct-s'+i,'direct-i'+j,'synthetic',at);db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run(id+'-j',id,i===2?'correct':'wrong',at);}
 }
 async function make(equal=false){
  const items=['基础',equal?'基础':'中等'].flatMap((difficulty,i)=>Array.from({length:8},(_,j)=>({prompt:'tier-'+i+'-'+j,itemType:'解答',difficulty,variantKey:['foundation','challenge'][i]})));
  const made=await f.api('/api/teacher/drafts',f.auth,{classId:f.a.id,title:'two papers',unit:'unit',items});assert.equal(made.status,200,JSON.stringify(made.data));return made.data.draftId;
 }
 const draftId=await make();
 const baseline=f.count(['assignments','assignment_recipients','notifications']);
 const call=(action,params,classId=f.a.id)=>JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_assign',action,classId,params});
 async function start(text='发出去，给学生'){const r=await f.send(text,null);assert.equal(r.status,202);const e=await f.poll();assert.equal(e.id,r.data.messageId);assert.match(e.text,/已启用直接发布/);return e}
 async function tool(e,action,params,classId){const response=await f.reply(e.id,call(action,params,classId));assert.equal(response.status,200);const next=await f.poll();assert.ok(next);return {next,result:JSON.parse(next.text)};}
 let e=await start();let r=await tool(e,'publish',{draftId},f.b.id);assert.equal(r.result.ok,false);await f.reply(r.next.id,'未发布');assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),baseline);
 e=await start();r=await tool(e,'inspect_publish',{draftId});assert.equal(r.result.ok,true);assert.equal(r.result.result.rankable,true);assert.equal(r.result.result.studentCount,4);assert.ok(!r.next.text.includes('SECRET RAW ANSWER'));assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),baseline);
 const publish=await tool(r.next,'publish',{draftId});assert.equal(publish.result.ok,true,JSON.stringify(publish.result));const got=publish.result.result;assert.equal(got.recipientCount,4);assert.equal(got.insufficientEvidenceCount,1);assert.deepEqual(got.variantCounts,{foundation:3,challenge:1});
 await f.reply(publish.next.id,'已发布');
 const assignment=got.assignmentId;
 for(let i=0;i<4;i++){
  const auth=(await f.api('/api/login',null,{username:'student-'+i,password:'pw'})).data.token;
  const detail=await f.api('/api/student/assignments/'+assignment,auth);assert.equal(detail.status,200);
  assert.equal(detail.data.items.length,8);assert.ok(detail.data.items.every(x=>x.prompt.startsWith('tier-'+(i===2?1:0)+'-')));
 }
 const after=f.count(['assignments','assignment_recipients','notifications']);
 e=await start();r=await tool(e,'publish',{draftId});assert.equal(r.result.ok,true);assert.equal(r.result.result.assignmentId,assignment);assert.equal(r.result.result.alreadyPublished,true);await f.reply(r.next.id,'此前已发布');assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),after);
 const tied=await make(true);e=await start();r=await tool(e,'publish',{draftId:tied});assert.equal(r.result.ok,false);assert.equal(r.result.error,'variant_selection_required');
 const inspected=await tool(r.next,'inspect_publish',{draftId:tied});assert.equal(inspected.result.ok,true);assert.equal(inspected.result.result.rankable,false);
 const invalid=await tool(inspected.next,'publish',{draftId:tied,recipients:[{studentId:f.students[0].id,variantKey:'made-up'}]});assert.equal(invalid.result.ok,false);
 const valid=await tool(invalid.next,'publish',{draftId:tied,variantKey:'challenge'});assert.equal(valid.result.ok,true,JSON.stringify(valid.result));assert.equal(valid.result.result.recipientCount,4);
 await f.reply(valid.next.id,'已发布');
 const hist=(await f.api('/api/teacher/chat/messages?after=0',f.auth)).data.messages;
 assert.ok(hist.some(m=>m.role==='tool'&&m.artifact?.assignmentId===assignment));
});
test('direct publish defaults closed without explicit synthetic capability',async t=>{
 const f=await fixture(t,true,false),draft=(await f.api('/api/teacher/drafts',f.auth,{classId:f.a.id,title:'single',items:Array.from({length:8},(_,i)=>({prompt:'q'+i,itemType:'解答',difficulty:'基础'}))})).data.draftId;
 const baseline=f.count(['assignments','assignment_recipients','notifications']);
 const sent=await f.send('发出去',null),e=await f.poll();assert.equal(e.id,sent.data.messageId);assert.ok(!e.text.includes('已启用直接发布'));
 await f.reply(e.id,JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_assign',action:'publish',classId:f.a.id,params:{draftId:draft}}));
 const receipt=await f.poll();assert.equal(JSON.parse(receipt.text).ok,false);await f.reply(receipt.id,'未发布');assert.deepEqual(f.count(['assignments','assignment_recipients','notifications']),baseline);
 assert.throws(()=>bridgeConfig({HS_VIKA_DIRECT_PUBLISH:'1'}),/requires/);
});

test('authorized Agent queries exact published recipients, paginated assignments and real submission/revision status',async t=>{
 const f=await fixture(t,true,true),db=f.db,at=new Date().toISOString();
 const made=await f.api('/api/teacher/drafts',f.auth,{classId:f.a.id,title:'new classroom receipt',unit:'unit',items:Array.from({length:8},(_,i)=>({prompt:'question '+i,itemType:'解答',difficulty:'基础'}))});
 assert.equal(made.status,200);const draftId=made.data.draftId;
 const call=(tool,action,params,classId=f.a.id)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,classId,params});
 async function start(text){const sent=await f.send(text,null),e=await f.poll();assert.equal(e.id,sent.data.messageId);assert.match(e.text,/homework_check.submissions/);return e}
 async function tool(e,tool,action,params,classId){const r=await f.reply(e.id,call(tool,action,params,classId));assert.equal(r.status,200);const next=await f.poll();assert.ok(next);return {next,data:JSON.parse(next.text)}}
 let e=await start('发出去');const pub=await tool(e,'homework_assign','publish',{draftId});assert.equal(pub.data.ok,true,JSON.stringify(pub.data));const published=pub.data.result.assignmentId;assert.equal(pub.data.result.recipientCount,4);assert.ok(pub.data.result.sampleRecipient.displayName);assert.equal(pub.data.result.sampleRecipient.variantKey,'base');
 const same=await tool(pub.next,'homework_check','submissions',{assignmentId:published,studentName:'低甲'});assert.equal(same.data.ok,true,JSON.stringify(same.data));assert.equal(same.data.result.students.length,1);assert.equal(same.data.result.students[0].displayName,'低甲');assert.equal(same.data.result.students[0].status,'not_submitted');assert.equal(same.data.result.students[0].variantKey,'base');assert.ok(!JSON.stringify(same.data).includes('studentId'));await f.reply(same.next.id,'真实查询完成');
 const student=f.students[0];const item=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(published);
 for(const [id,kind] of [['initial-real','initial'],['revision-real','revision']]){
  db.prepare('INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,?,?)').run(id,published,student.id,kind,at);
  db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run(id+'-ans',id,item.id,'PRIVATE RAW ANSWER',at);
  if(kind==='revision')db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher','correct',?)").run(id+'-j',id+'-ans',at);
 }
 const baseline=f.count(['assignments','assignment_recipients','submissions','judgments','notifications']);
 e=await start('之前那份作业');let r=await tool(e,'homework_assign','list',{limit:1});assert.equal(r.data.ok,true);assert.equal(r.data.result.assignments[0].assignmentId,published);assert.equal(r.data.result.hasMore,true);
 r=await tool(r.next,'homework_check','submissions',{draftId,limit:2});assert.equal(r.data.ok,true);assert.equal(r.data.result.students.length,2);assert.equal(r.data.result.hasMore,true);assert.equal(r.data.result.recipientCount,4);
 r=await tool(r.next,'homework_check','submissions',{studentName:'低甲'});assert.equal(r.data.ok,true);const row=r.data.result.students[0];assert.equal(row.displayName,'低甲');assert.equal(row.status,'received');assert.equal(row.rounds,2);assert.equal(row.revisionCount,1);assert.equal(row.judgedCount,1);assert.ok(!JSON.stringify(r.data).includes('PRIVATE RAW ANSWER'));
 await f.reply(r.next.id,'已查实');assert.deepEqual(f.count(['assignments','assignment_recipients','submissions','judgments','notifications']),baseline);
 e=await start('查询');r=await tool(e,'homework_check','submissions',{assignmentId:published},f.b.id);assert.equal(r.data.ok,false);await f.reply(r.next.id,'不能跨班查询');assert.deepEqual(f.count(['assignments','assignment_recipients','submissions','judgments','notifications']),baseline);
 e=await start('查未收到的同学');r=await tool(e,'homework_check','submissions',{assignmentId:published,studentName:'外班不可见'});assert.equal(r.data.ok,true);assert.equal(r.data.result.queryStatus,'not_found');assert.equal(r.data.result.students.length,0);await f.reply(r.next.id,'未找到');
 e=await start('查看原发布');r=await tool(e,'homework_assign','inspect_publish',{draftId,limit:1});assert.equal(r.data.ok,true);assert.equal(r.data.result.assignmentId,published);assert.equal(r.data.result.students.length,1);await f.reply(r.next.id,'已查');
});

test('independent tools: detail+learning+context+plan+classification+status and scoped resources',async t=>{
 const f=await fixture(t,true,true);
 await f.send('检查低甲的作业详情、规划练习并修订草稿分类',null);let e=await f.poll();
 const run=async(tool,action,params,cls=f.a.id)=>{assert.equal((await f.reply(e.id,JSON.stringify({type:'homework.tool_call',version:1,classId:cls,tool,action,params}))).status,200);e=await f.poll();assert.ok(e);return JSON.parse(e.text);};
 let r=await run('homework_check','student_detail',{studentId:f.students[0].id,assignmentId:'a1'});
 assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.items[0].currentRound.text,'SECRET RAW ANSWER student-0');
 r=await run('homework_check','student_detail',{studentId:f.students[0].id,assignmentId:'b1'});assert.equal(r.ok,false);
 r=await run('homework_check','student_detail',{studentId:f.students[1].id,assignmentId:'a1'});assert.equal(r.ok,false);
 r=await run('homework_check','learning',{studentId:f.students[0].id});assert.equal(r.ok,true,JSON.stringify(r));assert.ok(!JSON.stringify(r).includes('SECRET RAW ANSWER'));
 r=await run('homework_build','context',{unit:'unit'});assert.equal(r.ok,true,JSON.stringify(r));
 r=await run('homework_build','plan',{mode:'by_goal',tierPlan:[{key:'base',total:8}]});assert.equal(r.ok,true,JSON.stringify(r));
 r=await run('homework_build','plan',{mode:'by_goal',tierPlan:[{key:'base',total:999999}]});assert.equal(r.ok,false);
 r=await run('homework_assign','status',{assignmentId:'a1'});assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.recipientCount,1);
 r=await run('homework_assign','status',{assignmentId:'x1'});assert.equal(r.ok,false);
 r=await run('homework_build','save_draft',{title:'新编草稿',unit:'unit',items:Array.from({length:8},(_,i)=>({prompt:'真实合成题'+i,itemType:'解答',difficulty:'基础'}))});assert.equal(r.ok,true,JSON.stringify(r));const d=r.result.draftId;
 r=await run('homework_build','draft_detail',{draftId:d});assert.equal(r.ok,true,JSON.stringify(r));const item=r.result.items[0].itemId;
 r=await run('homework_build','revise_classification',{draftId:d,itemId:item,classification:{difficulty:'中等'}});assert.equal(r.ok,true,JSON.stringify(r));assert.equal(f.db.prepare('SELECT difficulty FROM draft_items WHERE id=?').get(item).difficulty,'中等');
 r=await run('homework_build','revise_classification',{draftId:d,itemId:'a1i',classification:{difficulty:'中等'}});assert.equal(r.ok,false);assert.equal(f.db.prepare('SELECT difficulty FROM assignment_items WHERE id=?').get('a1i').difficulty,'基础');await f.reply(e.id,'独立工具检查完毕');
});

test('autonomous same-class tools use direct unit search, repeat reads and create multiple uniform drafts',async t=>{
 const f=await fixture(t,true,true);const {importLeetCodeQuestionBank,importPythonQuestionBank}=await import('../src/question-bank.mjs');
 importLeetCodeQuestionBank(f.db);importPythonQuestionBank(f.db);await f.send('出两份不同练习草稿',null);let e=await f.poll();
 const run=async(tool,action,params)=>{assert.equal((await f.reply(e.id,JSON.stringify({type:'homework.tool_call',version:1,classId:f.a.id,tool,action,params}))).status,200);e=await f.poll();assert.ok(e);return JSON.parse(e.text);};
 const rank=await run('homework_check','learning_rank',{studentName:'低甲'});assert.equal(rank.ok,true,JSON.stringify(rank));const unit=rank.result.personalTarget.eligibleUnits.find(x=>x.questionCount>=8).unit;
 const a=await run('homework_build','search_bank',{unit});assert.equal(a.ok,true,JSON.stringify(a));
 const b=await run('homework_build','search_bank',{unit});assert.equal(b.ok,true,JSON.stringify(b));assert.equal(b.result.quotas.hardConstraints.minimumNamedVariants,0);
 const n=b.result.quotas.hardConstraints.minItemsPerPaper,base={bankResultId:b.resultId,unit,items:b.result.questions.slice(0,n).map(q=>({bankId:q.bankId})),audience:'class'};
 const c=await run('homework_build','save_draft',{...base,title:'统一卷甲'});assert.equal(c.ok,true,JSON.stringify(c));
 const d=await run('homework_build','save_draft',{...base,title:'统一卷乙'});assert.equal(d.ok,true,JSON.stringify(d));assert.notEqual(c.result.draftId,d.result.draftId);
 assert.equal(f.db.prepare('SELECT count(*) n FROM drafts WHERE id IN (?,?)').get(c.result.draftId,d.result.draftId).n,2);await f.reply(e.id,'两个草稿已建');
});

test('autonomous personal practice: named learning, actual bank, draft and exact recipient publication',async t=>{
 const f=await fixture(t,true,true);const {importLeetCodeQuestionBank,importPythonQuestionBank}=await import('../src/question-bank.mjs');
 importLeetCodeQuestionBank(f.db);importPythonQuestionBank(f.db);
 const sent=await f.send('给低甲布置一份适合的练习',null);assert.equal(sent.status,202);let e=await f.poll();
 const run=async(tool,action,params,cls=f.a.id)=>{assert.equal((await f.reply(e.id,JSON.stringify({type:'homework.tool_call',version:1,classId:cls,tool,action,params}))).status,200);e=await f.poll();assert.ok(e);return JSON.parse(e.text);};
 const a=await run('homework_check','learning_rank',{studentName:'低甲'});assert.equal(a.ok,true,JSON.stringify(a));assert.equal(a.result.personalTarget.studentId,f.students[0].id);
 const unit=a.result.personalTarget.eligibleUnits.find(u=>u.questionCount>=8)?.unit;assert.ok(unit);
 const b=await run('homework_build','search_bank',{reviewId:a.resultId,unit});assert.equal(b.ok,true,JSON.stringify(b));
 const n=b.result.quotas.hardConstraints.minItemsPerPaper;
 const c=await run('homework_build','save_draft',{reviewId:a.resultId,unit,title:'低甲专属练习',items:b.result.questions.slice(0,n).map(q=>({bankId:q.bankId}))});assert.equal(c.ok,true,JSON.stringify(c));
 const d=await run('homework_assign','publish',{draftId:c.result.draftId});assert.equal(d.ok,true,JSON.stringify(d));assert.equal(d.result.recipientCount,1);
 assert.equal(f.db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id=?').get(d.result.assignmentId).student_id,f.students[0].id);await f.reply(e.id,'已发布本人');
});
test('teacher confirms explicit resource actions in actual chat; model cannot confirm',async t=>{
 const f=await fixture(t,true,true);
 const call=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,classId:f.a.id,tool,action,params});
 await f.send('建立一个草稿并删除它',null);let e=await f.poll();
 const run=async(tool,action,params)=>{assert.equal((await f.reply(e.id,call(tool,action,params))).status,200);e=await f.poll();assert.ok(e);return JSON.parse(e.text);};
 const card=async(action)=>{const res=await f.api('/api/teacher/chat/messages?after=0',f.auth);assert.equal(res.status,200);const row=res.data.messages.filter(m=>m.role==='tool').map(m=>({m,t:JSON.parse(m.content)})).filter(x=>x.t.teacherAction?.snapshot.action===action).at(-1);assert.ok(row);return {path:'/api/conversations/'+row.m.conversationId+'/teacher-action/'+row.m.id,token:row.t.teacherAction.token,data:row.t.teacherAction};};
 let r=await run('homework_build','save_draft',{title:'待删除草稿',unit:'unit',items:Array.from({length:8},(_,i)=>({prompt:'删除测试题'+i,itemType:'解答',difficulty:'基础'}))});assert.equal(r.ok,true,JSON.stringify(r));const d=r.result.draftId;
 r=await run('homework_build','delete_draft',{draftId:d});assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.status,'confirmation_required');assert.ok(!Object.hasOwn(r.result,'token'));assert.ok(f.db.prepare('SELECT id FROM drafts WHERE id=?').get(d));
 let ticket=await card('homework_build.delete_draft');assert.ok(!e.text.includes(ticket.token));
 assert.notEqual((await f.api(ticket.path,f.other,{confirmation:ticket.token,decision:'confirm'})).status,200);
 assert.notEqual((await f.api(ticket.path,f.student,{confirmation:ticket.token,decision:'confirm'})).status,200);
 assert.notEqual((await f.api(ticket.path,f.auth,{confirmation:'forged',decision:'confirm'})).status,200);
 assert.ok(f.db.prepare('SELECT id FROM drafts WHERE id=?').get(d));
 let out=await f.api(ticket.path,f.auth,{confirmation:ticket.token,decision:'confirm'});assert.equal(out.status,200,JSON.stringify(out));assert.equal(out.data.state,'confirmed');assert.equal(f.db.prepare('SELECT id FROM drafts WHERE id=?').get(d),undefined);
 out=await f.api(ticket.path,f.auth,{confirmation:ticket.token,decision:'confirm'});assert.equal(out.status,200);assert.equal(out.data.state,'confirmed');
 r=await run('homework_assign','close',{assignmentId:'a1'});assert.equal(r.ok,true,JSON.stringify(r));ticket=await card('homework_assign.close');
 assert.equal(f.db.prepare("SELECT status FROM assignments WHERE id='a1'").get().status,'published');
 out=await f.api(ticket.path,f.auth,{confirmation:ticket.token,decision:'cancel'});assert.equal(out.status,200,JSON.stringify(out));assert.equal(out.data.state,'cancelled');
 assert.equal(f.db.prepare("SELECT status FROM assignments WHERE id='a1'").get().status,'published');
 r=await run('homework_assign','close',{assignmentId:'a1'});assert.equal(r.ok,true,JSON.stringify(r));ticket=await card('homework_assign.close');
 out=await f.api(ticket.path,f.auth,{confirmation:ticket.token,decision:'confirm'});assert.equal(out.status,200,JSON.stringify(out));assert.equal(f.db.prepare("SELECT status FROM assignments WHERE id='a1'").get().status,'closed');
 r=await run('homework_check','student_detail',{assignmentId:'a1',studentId:f.students[0].id});assert.equal(r.ok,true,JSON.stringify(r));
 const actual=r.result.items[0].currentRound;assert.equal(actual.judgment.verdict,'wrong');
 r=await run('homework_check','correct',{answerId:actual.answerId,verdict:'correct',expectedJudgmentId:actual.judgment.id,reason:'老师复核'});assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.status,'confirmation_required');ticket=await card('homework_check.correct');assert.ok(!e.text.includes(ticket.token));
 assert.equal(f.db.prepare("SELECT count(*) n FROM corrections WHERE answer_id=?").get(actual.answerId).n,0);
 out=await f.api(ticket.path,f.auth,{confirmation:ticket.token,decision:'confirm'});assert.equal(out.status,200,JSON.stringify(out));assert.equal(out.data.state,'confirmed');
 assert.equal(f.db.prepare("SELECT count(*) n FROM corrections WHERE answer_id=?").get(actual.answerId).n,1);
 assert.equal((await card('homework_check.correct')).data.state,'confirmed');
 await f.reply(e.id,'确认操作完成');
});
test('autonomous automatic grading works through real HTTP, manual judgment awaits real confirmation',async t=>{
 const f=await fixture(t,true,true);
 const call=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,classId:f.a.id,tool,action,params});
 await f.send('创建测试卷并布置给全班',null);let e=await f.poll();
 const run=async(tool,action,params)=>{assert.equal((await f.reply(e.id,call(tool,action,params))).status,200);e=await f.poll();assert.ok(e);return JSON.parse(e.text);};
 let r=await run('homework_build','save_draft',{title:'批改验证卷',unit:'unit',items:Array.from({length:8},(_,i)=>({prompt:'合成批改题'+i,itemType:'解答',difficulty:'基础',referenceAnswer:'实际作答'}))});assert.equal(r.ok,true,JSON.stringify(r));
 r=await run('homework_assign','publish',{draftId:r.result.draftId});assert.equal(r.ok,true,JSON.stringify(r));const assignmentId=r.result.assignmentId;
 await f.reply(e.id,'试卷已发');
 const items=f.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(assignmentId);
 const sub=await f.api('/api/student/assignments/'+assignmentId+'/submit',f.student,{answers:Object.fromEntries(items.slice(0,2).map(i=>[i.id,'实际作答']))});assert.equal(sub.status,200,JSON.stringify(sub));
 await f.send('批改低甲两道作答',null);e=await f.poll();
 r=await run('homework_check','fetch_pending',{assignmentId,studentId:f.students[0].id});assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.tasks.length,2);
 const [claimed,manual]=r.result.tasks,params={answerId:claimed.answerId,taskId:claimed.taskId,claimAttempt:claimed.claimAttempt,verdict:'correct',evidenceQuote:'实际作答'};
 r=await run('homework_check','record_judgment',{...params,claimAttempt:claimed.claimAttempt+1});assert.equal(r.ok,false);
 r=await run('homework_check','record_judgment',params);assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.recorded,true);
 r=await run('homework_check','student_detail',{assignmentId,studentId:f.students[0].id});assert.equal(r.ok,true,JSON.stringify(r));
 r=await run('homework_check','manual_judge',{answerId:manual.answerId,verdict:'wrong',cause:'教师复核',expectedJudgmentId:null});assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.result.status,'confirmation_required');
 const history=(await f.api('/api/teacher/chat/messages?after=0',f.auth)).data.messages;
 const source=history.filter(m=>m.role==='tool').map(m=>({m,t:JSON.parse(m.content)})).find(x=>x.t.teacherAction?.snapshot.action==='homework_check.manual_judge');assert.ok(source);
 assert.ok(!e.text.includes(source.t.teacherAction.token));assert.equal(f.db.prepare('SELECT count(*) n FROM judgments WHERE answer_id=?').get(manual.answerId).n,0);
 const out=await f.api('/api/conversations/'+source.m.conversationId+'/teacher-action/'+source.m.id,f.auth,{confirmation:source.t.teacherAction.token,decision:'confirm'});
 assert.equal(out.status,200,JSON.stringify(out));assert.equal(f.db.prepare('SELECT count(*) n FROM judgments WHERE answer_id=?').get(manual.answerId).n,1);
 await f.reply(e.id,'批改已完成');
});

test('Chrome teacher action card confirms only on real teacher click',{skip:!process.env.HS_CHROME_EXECUTABLE},async t=>{
 const f=await fixture(t,true,true);
 await f.send('关闭这份作业 a1',null);let e=await f.poll();
 const envelope=JSON.stringify({type:'homework.tool_call',version:1,classId:f.a.id,tool:'homework_assign',action:'close',params:{assignmentId:'a1'}});
 assert.equal((await f.reply(e.id,envelope)).status,200);e=await f.poll();assert.equal(JSON.parse(e.text).result.status,'confirmation_required');await f.reply(e.id,'请教师确认');
 assert.equal(f.db.prepare("SELECT status FROM assignments WHERE id='a1'").get().status,'published');
 const {spawn}=await import('node:child_process'),fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const pause=n=>new Promise(r=>setTimeout(r,n)),profile=fs.mkdtempSync(path.join(os.tmpdir(),'teacher-action-ui-'));
 const child=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'--window-size=1365,900',f.base],{windowsHide:true,stdio:'ignore'});
 let ws;try{
  let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}
  const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(x=>x.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{const m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}};
  const send=(method,params={})=>new Promise(r=>{const id=++idx;pending.set(id,r);ws.send(JSON.stringify({id,method,params}));});
  const ev=async(fn,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+fn.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value;};
  const waitFor=async fn=>{for(let i=0;i<80;i++){try{if(await ev(fn))return}catch{}await pause(100)}throw Error('timeout '+fn);};
  await waitFor(()=>document.readyState==='complete');await ev(token=>localStorage.setItem('hs_teacher_token',token),f.auth);
  await send('Page.navigate',{url:f.base+'/teacher.html'});await waitFor(()=>document.querySelector('.teacher-action-card .teacher-action-buttons button:last-child'));
  assert.equal(await ev(()=>document.querySelector('.teacher-action-card h3').textContent),'确认关闭作业');
  assert.equal(await ev(()=>document.querySelector('.teacher-action-card .teacher-action-target').textContent),'a1');
  assert.equal(await ev(()=>document.querySelector('.teacher-action-card .teacher-action-status').textContent),'等待教师确认，尚未执行。');
  assert.equal(f.db.prepare("SELECT status FROM assignments WHERE id='a1'").get().status,'published');
  await ev(()=>document.querySelector('.teacher-action-card .teacher-action-buttons button:last-child').click());
  await waitFor(()=>document.querySelector('.teacher-action-card .teacher-action-status').textContent==='作业已关闭');
  assert.equal(f.db.prepare("SELECT status FROM assignments WHERE id='a1'").get().status,'closed');
  await send('Page.navigate',{url:f.base+'/teacher.html'});await waitFor(()=>document.querySelector('.teacher-action-card .teacher-action-status')?.textContent==='作业已关闭');
  assert.equal(await ev(()=>document.querySelector('.teacher-action-card .teacher-action-buttons').hidden),true);
 }finally{if(ws)ws.close();child.kill();}
});