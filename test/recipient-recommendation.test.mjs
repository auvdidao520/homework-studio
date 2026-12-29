import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {gradingHandlers,getEffectiveJudgment} from '../src/grading.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import {setQuotas} from '../src/config.mjs';
import {recommendRecipients} from '../src/recipient-recommendation.mjs';
import {createAppServer} from '../src/server.mjs';

// Optional real browser integration; isolated fixture and a new temporary Chrome profile.
async function browserPublish(origin,draft,students){
 const {spawn}=await import('node:child_process');
 const fs=await import('node:fs/promises');
 const os=await import('node:os');
 const path=await import('node:path');
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const profile=await fs.mkdtemp(path.join(os.tmpdir(),'hs-layered-chrome-'));
 const chrome=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'--window-size=1400,900','about:blank'],{stdio:'ignore',windowsHide:true});
 let socket;
 try{
   let port;
   for(let i=0;i<100&&!port;i++){try{port=Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(!port)await sleep(100);}
   assert.ok(port,'isolated browser started');
   const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
   socket=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);
   await new Promise((res,rej)=>{socket.onopen=res;socket.onerror=rej;});
   let next=0;const pending=new Map();
   socket.onmessage=e=>{const msg=JSON.parse(e.data);if(msg.id&&pending.has(msg.id)){const [resolve,reject]=pending.get(msg.id);pending.delete(msg.id);msg.error?reject(new Error(msg.error.message)):resolve(msg.result);}};
   const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,[resolve,reject]);socket.send(JSON.stringify({id,method,params}));});
   const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.text);return r.result.value;};
   const wait=async expression=>{for(let i=0;i<100;i++){if(await evaluate(expression))return;await sleep(100);}throw new Error('Browser condition timed out: '+expression);};
   await send('Page.navigate',{url:origin+'/compose.html?draftId='+draft});
   await wait("!!document.getElementById('hsLoginUser')");
   await evaluate("document.getElementById('hsLoginUser').value='teacher';document.getElementById('hsLoginPass').value='pw';document.querySelector('#gate button').click()");
   await wait("document.getElementById('detailTitle')?.textContent==='Tiered draft' && document.querySelectorAll('[data-recipient]').length===5");
   await evaluate("document.getElementById('recommendLoad').click()");
   await wait("document.querySelectorAll('[data-recommendation] button').length===3");
   assert.equal(await evaluate("document.querySelectorAll('[data-selected]:checked').length"),0);
   const find=(student,i)=>"document.querySelector('[data-recipient="+JSON.stringify(student.id)+"]')"+i;
   await evaluate(find(students[0],".querySelector('[data-recommendation] button').click()"));
   assert.equal(await evaluate(find(students[0],".querySelector('[data-variant]').value")),'Z');
   assert.equal(await evaluate(find(students[0],".querySelector('[data-selected]').checked")),false);
   await evaluate(find(students[0],".querySelector('[data-variant]').value='C';")+find(students[0],".querySelector('[data-variant]').dispatchEvent(new Event('change'));")+find(students[0],".querySelector('[data-hints]').click();")+find(students[0],".querySelector('[data-selected]').click()"));
   await evaluate(find(students[1],".querySelector('[data-recommendation] button').click();")+find(students[1],".querySelector('[data-selected]').click()"));
   await evaluate("document.getElementById('publishBtn').click()");
   await wait("document.getElementById('publishPreview').hidden===false");
   const summary=await evaluate("document.getElementById('publicationSummary').textContent");
   assert.match(summary,/教师已调整建议/);assert.match(summary,/符合本地建议/);
   assert.equal(await evaluate("document.querySelectorAll('[data-selected]:checked').length"),2);
   return {confirm:async()=>{await evaluate("document.getElementById('confirmPublish').click()");await wait("document.getElementById('detailCard').style.display==='none'");},close:()=>socket.close()};
 }catch(e){socket?.close();chrome.kill();throw e;}
 finally{
   // Browser is retained only until explicit confirmation. Cleanup is registered below.
   if(socket&&socket.readyState===WebSocket.OPEN)socket.addEventListener('close',()=>chrome.kill(),{once:true});
 }
}

test('local suggestions use judged same-unit paper, omit raw answers, never publish, and honor teacher/class scope',async(t)=>{
 const db=openDb(':memory:');
 const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'});
 const other=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
 const cls=A.createClass(db,teacher.id,'Class'), separate=A.createClass(db,teacher.id,'Separate');
 const students=A.importStudents(db,teacher.id,cls.id,Array.from({length:5},(_,i)=>({username:'s'+i,displayName:'Student '+i,password:'pw'})));
 const [foreign]=A.importStudents(db,teacher.id,separate.id,[{username:'foreign',displayName:'Foreign',password:'pw'}]);
 setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
 const dispatcher=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),gradingHandlers()]});
 const dispatch=(tool,action,params)=>dispatcher.dispatch(teacher,tool,action,params,{classId:cls.id});
 const unit='Python 嵌套循环';
 const initial={title:'最近一次练习',unit,items:Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'解答',difficulty:'基础'}))};
 const original=dispatch('homework_build','save_draft',initial);
 const pub=dispatch('homework_assign','publish',{draftId:original.draftId});
 const paper=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(pub.assignmentId);
 for(let s=0;s<4;s++){
   const answers=Object.fromEntries(paper.map((q,i)=>[q.id,s===3&&i===7?'':'SECRET-SYNTHETIC-ANSWER']));
   submitAnswers(db,students[s].id,pub.assignmentId,answers);
   const sub=db.prepare('SELECT id FROM submissions WHERE assignment_id=? AND student_id=?').get(pub.assignmentId,students[s].id);
   const ids=db.prepare('SELECT id FROM answers WHERE submission_id=? ORDER BY rowid').all(sub.id);
   for(let i=0;i<ids.length;i++){
     if(s===3&&i===7)continue;
     dispatch('homework_check','manual_judge',{answerId:ids[i].id,verdict:s===0?'wrong':s===1?'partial':'correct',cause:'Synthetic'});
   }
 }
 const tiers=['Z','A','C'];
 const tierItems=tiers.flatMap((variantKey,k)=>Array.from({length:8},(_,i)=>({
   prompt:'Tier '+variantKey+i, itemType:'解答',difficulty:['基础','中等','困难'][k],examMethod:k===2?'综合应用':undefined,variantKey,
 })));
 const draft=dispatch('homework_build','save_draft',{title:'Tiered draft',unit,items:tierItems}).draftId;
 const recommendation=recommendRecipients(db,teacher.id,draft);
 const expected=['Z','A','C',null,null];
 for(let i=0;i<students.length;i++)assert.equal(recommendation.recommendations.find(r=>r.studentId===students[i].id).variantKey,expected[i]);
 assert.equal(recommendation.recommendations.find(r=>r.studentId===students[3].id).evidence.unjudged,1);
 assert.ok(!JSON.stringify(recommendation).includes('SECRET-SYNTHETIC-ANSWER'));
 assert.ok(!JSON.stringify(recommendation).includes(foreign.id));
 assert.equal(recommendRecipients(db,other.id,draft),null);
 const server=createAppServer({db,vika:null});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
 const origin='http://127.0.0.1:'+server.address().port;
 async function api(path,body,auth=''){
   const response=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
   return {status:response.status,...await response.json()};
 }
 const auth=(await api('/api/login',{username:'teacher',password:'pw'})).token;
 const foreignAuth=(await api('/api/login',{username:'other',password:'pw'})).token;
 const studentAuth=(await api('/api/login',{username:'s0',password:'pw'})).token;
 const path='/api/teacher/drafts/'+draft;
 assert.equal((await api(path+'/recommend-recipients',undefined,foreignAuth)).status,403);
 assert.equal((await api(path+'/recommend-recipients',undefined,studentAuth)).status,403);
 assert.equal((await api(path+'/recommend-recipients',undefined)).status,401);
 assert.deepEqual((await api(path+'/recommend-recipients',undefined,auth)).recommendation,recommendation);
 assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draft).n,0);
 // A teacher can overwrite a recommendation; publication remains explicit.
 const recipients=[{studentId:students[0].id,variantKey:'C',support:{hints:false}},{studentId:students[1].id,variantKey:'A',support:{hints:true}}];
 if(process.env.HS_CHROME_EXECUTABLE){
   const browser=await browserPublish(origin,draft,students);
   try{assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draft).n,0);await browser.confirm();}
   finally{browser.close();}
 }else{
   const preview=(await api(path+'/preview-publish',{recipients},auth)).preview;
   assert.equal(preview.recipients[0].variantKey,'C');
   assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draft).n,0);
   assert.equal((await api(path+'/publish-confirmed',{recipients,confirmation:preview.confirmation},auth)).status,200);
 }
 assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draft).n,1);
 assert.equal((await api(path+'/recommend-recipients',undefined,auth)).status,409);
 const assignment=db.prepare('SELECT id FROM assignments WHERE draft_id=?').get(draft).id;
 const studentPaper=await api('/api/student/assignments/'+assignment,undefined,studentAuth);
 assert.equal(studentPaper.variantKey,'C');
 assert.equal(studentPaper.items.length,8);
 assert.ok(studentPaper.items.every(i=>i.prompt.startsWith('Tier C')));
 assert.equal(db.prepare('SELECT count(*) n FROM submissions WHERE assignment_id=?').get(pub.assignmentId).n,4);
 assert.equal(db.prepare('SELECT count(*) n FROM judgments').get().n,31);
});

test('batch evidence: 500 synthetic students, exact latest and judgment semantics, constant query count',()=>{
  const db=openDb(':memory:');
  try{
    const teacher=A.createUser(db,{role:'teacher',username:'benchmark','displayName':'Synthetic',password:'pw'});
    const cls=A.createClass(db,teacher.id,'Synthetic class');
    const n=500,time='2026-01-01T00:00:00Z',unit='Synthetic loops';
    const addUser=db.prepare("INSERT INTO users(id,role,username,display_name,password_hash,created_at) VALUES(?,'student',?,?,?,?)");
    const addMember=db.prepare('INSERT INTO class_members(class_id,user_id) VALUES(?,?)');
    const addRecipient=db.prepare("INSERT INTO assignment_recipients(id,assignment_id,student_id,variant_key) VALUES(?,'history',?,?)");
    const addSub=db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,'history',?,?,?)");
    const addAnswer=db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)');
    const addJudgment=db.prepare('INSERT INTO judgments(id,answer_id,source,verdict,superseded,created_at) VALUES(?,?,?,?,?,?)');
    db.prepare("INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES('history',?,?,?,?,?,?)").run(cls.id,teacher.id,'Prior exercise',unit,time,time);
    const addItem=db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,variant_key,prompt) VALUES(?,'history',?,?,?)");
    for(let i=0;i<4;i++)addItem.run('base-'+i,i,'base','Base '+i);
    for(let i=0;i<4;i++){addItem.run('low-'+i,4+i,'low','Low '+i);addItem.run('high-'+i,4+i,'high','High '+i);}
    db.exec('BEGIN');
    for(let s=0;s<n;s++){
      const id='s-'+s,variant=s%2?'high':'low';
      addUser.run(id,id,'Synthetic '+s,'unused synthetic',time);
      addMember.run(cls.id,id);
      if(s===0)continue;
      addRecipient.run('r-'+s,id,variant);
      if(s===1)continue;
      // Same timestamp deliberately; newest rowid wins.
      addSub.run('old-'+s,id,'initial',time);addSub.run('new-'+s,id,'revision',time);
      for(let i=0;i<8;i++){
        const item=(i<4?'base-':variant+'-')+(i%4),answer='new-'+s+'-'+i;
        const text=s%11===0&&i===1?'\u00a0\u3000\ufeff':s%13===0&&i===2?'\u0000':s%19===0&&i===3?'prefix\u0000suffix':'synthetic raw';
        addAnswer.run('old-'+s+'-'+i,'old-'+s,item,'old synthetic',time);
        addJudgment.run('old-j-'+s+'-'+i,'old-'+s+'-'+i,'teacher','wrong',0,time);
        if(s%17===0&&i===0)continue; // missing answer
        addAnswer.run(answer,'new-'+s,item,text,time);
        addJudgment.run('auto-early-'+answer,answer,'auto','wrong',0,time);
        addJudgment.run('auto-late-'+answer,answer,'auto','correct',0,time);
        addJudgment.run('auto-sup-'+answer,answer,'auto','partial',1,time);
        if(s%3===0){
          addJudgment.run('teacher-early-'+answer,answer,'teacher','wrong',0,time);
          addJudgment.run('teacher-late-'+answer,answer,'teacher','partial',1,time);
        }else if(s%5===0){
          addJudgment.run('teacher-'+answer,answer,'teacher','unjudgeable',0,time);
        }
      }
    }
    db.exec('COMMIT');
    setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
    const d=createDispatcher({db,handlers:[buildHandlers()]});
    const draftId=d.dispatch(teacher,'homework_build','save_draft',{title:'Next',unit,items:[
      ...['L','M','H'].flatMap((variantKey,k)=>Array.from({length:8},(_,i)=>({prompt:variantKey+i,itemType:'解答',difficulty:['基础','中等','困难'][k],examMethod:k===2?'综合应用':undefined,variantKey})))
    ]},{classId:cls.id}).draftId;
    // Baseline uses the previous per-person/per-answer reads and the actual
    // existing grading resolution. Comparison checks returned evidence, not just scores.
    const startSlow=performance.now();
    const slow=new Map();
    for(let s=0;s<n;s++){
      const studentId='s-'+s;
      const recipient=db.prepare("SELECT variant_key FROM assignment_recipients WHERE assignment_id='history' AND student_id=?").get(studentId);
      const latest=db.prepare("SELECT id FROM submissions WHERE assignment_id='history' AND student_id=? ORDER BY received_at DESC,rowid DESC LIMIT 1").get(studentId);
      if(!recipient||!latest){slow.set(studentId,null);continue;}
      const assigned=db.prepare("SELECT id FROM assignment_items WHERE assignment_id='history' AND (variant_key='base' OR variant_key=?)").all(recipient.variant_key);
      const e={correct:0,partial:0,wrong:0,unjudged:0,total:assigned.length};
      for(const item of assigned){
        const a=db.prepare('SELECT id,text,instr(text,char(0)) AS has_nul FROM answers WHERE submission_id=? AND assignment_item_id=?').get(latest.id,item.id);
        const verdict=a?.has_nul===0&&a.text?.trim()?getEffectiveJudgment(db,a.id)?.verdict:null;
        if(['correct','partial','wrong'].includes(verdict))e[verdict]++;else e.unjudged++;
      }
      slow.set(studentId,e);
    }
    const baselineMs=performance.now()-startSlow;
    let calls=0;
    const counted={prepare(sql){const statement=db.prepare(sql);return {all(...params){calls++;return statement.all(...params);},get(...params){calls++;return statement.get(...params);}};}};
    const startFast=performance.now();
    const result=recommendRecipients(counted,teacher.id,draftId);
    const elapsed=performance.now()-startFast;
    assert.equal(result.recommendations.length,n);
    for(const r of result.recommendations){
      assert.deepEqual(r.evidence,slow.get(r.studentId),r.studentId);
      const e=r.evidence,rate=e?(e.correct+e.partial*.5)/e.total:null;
      assert.equal(r.variantKey,e&&e.total>=3&&e.unjudged===0?(rate<.5?'L':rate>=.8?'H':'M'):null,r.studentId);
    }
    assert.ok(calls<=8,'database statement count is constant: '+calls);
    assert.ok(!JSON.stringify(result).includes('synthetic raw'));
    console.log('500-student synthetic benchmark: prior loop '+baselineMs.toFixed(1)+' ms, batch '+elapsed.toFixed(1)+' ms, '+calls+' SQL statements');
  }finally{db.close();}
});
