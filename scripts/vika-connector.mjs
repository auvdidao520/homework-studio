// OVSA external connector 0.2. Stdout is protocol only. The Web service's
// restricted bridge token is never sent to the model or embedded in events.
import { openSync, fstatSync, readFileSync, closeSync, constants } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg=JSON.parse(process.env.PERSONAL_AGENT_CONNECTOR_CONFIG || '{}');
const fd=openSync(process.argv[2],constants.O_RDONLY|constants.O_NOFOLLOW);
let settings;
try {
  const stat=fstatSync(fd);
  if (!stat.isFile() || stat.size>8192 || (stat.mode & 0o077)) throw Error('Expected private connector settings (0600)');
  settings=JSON.parse(readFileSync(fd,'utf8'));
} finally { closeSync(fd); }
const name=cfg.instance, origin=new URL(settings.url), token=settings.token;
if (!/^[a-z][a-z0-9-]*$/.test(name || '') || !/^[!-~]{32,512}$/.test(token || '') || origin.username || origin.password ||
    origin.search || origin.hash || origin.pathname !== '/' ||
    !(origin.protocol==='https:' || (origin.protocol==='http:' && ['127.0.0.1','[::1]'].includes(origin.hostname)))) throw Error('Invalid Homework Studio connector configuration (use HTTPS or loopback)');
const write = f => process.stdout.write(JSON.stringify({protocol_version:'0.2',...f})+'\n');
async function api(path, body={}) {
  const r=await fetch(new URL('/api/vika/'+path,origin),{method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok) throw Error('Homework Studio returned HTTP '+r.status);
  return r.json();
}
let timer, polling=false, generation=0;
function stop(){ generation++; clearInterval(timer); timer=null; }
async function poll() {
  if(polling || !timer) return;
  polling=true; const g=generation;
  try {
    const {event:e}=await api('poll');
    if (e && g===generation && timer) write({type:'EVENT',id:e.id,connector:name,instance:name,kind:'message.created',
      occurred_at:e.at,subject:{type:'message',id:e.id},content:{title:e.proposalRequest==='revision'?'Homework Studio selected draft revision proposal request':e.toolResult?'Homework Studio authenticated tool result':e.automation?'Homework Studio automatic workflow enabled':'Homework Studio manual confirmation mode',text:e.text},
      actor:e.toolResult?{type:'app',id:'homework-studio-tool-results',name:'Homework Studio tool service'}:{type:'user',id:e.teacherId},
      conversation:{type:'p2p',id:e.conversationId},
      data:e.proposalRequest==='revision'?{homework_revision_proposal:true}:e.toolResult?{homework_tool_result:true}:{homework_automation:e.automation===true},
      message:{type:'text',id:e.id},
      reply_route:{action:'message.reply',input:{message_id:e.id}}});
  } catch { if (timer && g===generation) console.error('Homework Studio poll unavailable'); } finally {polling=false;}
}
const manifest={protocol_version:'0.2',name,version:'1.0',capabilities:['events','actions'],
  actions:{'message.reply':{content:['markdown'],idempotent:true,interim:false}},queries:[],
  auth_schema:{type:'object',additionalProperties:false},config_schema:{type:'object',additionalProperties:false}};
async function operation(r) {
  switch(r.operation){
    case 'spec': return {manifest};
    case 'check': await api('health'); return {};
    case 'start': if (!timer){timer=setInterval(poll,1500);setImmediate(poll);} return {};
    case 'pause': stop(); return {};
    case 'stop': stop(); setImmediate(()=>process.exit(0)); return {};
    case 'action': {
      const p=r.payload, i=p?.input;
      if(p?.name!=='message.reply'||i?.content?.type!=='markdown') throw Error('Only bound markdown replies supported');
      return api('reply',{id:i.message_id,key:i.idempotency_key,text:i.content.text});
    }
    default: throw Error('Unsupported operation');
  }
}
const rl=createInterface({input:process.stdin});
rl.on('line',async line=>{
  let r; try{ r=JSON.parse(line); }catch{return;}
  if(r.protocol_version!=='0.2'||r.type!=='REQUEST'||typeof r.id!=='string') return;
  try{write({type:'RESULT',request_id:r.id,ok:true,result:await operation(r)});}
  catch(e){write({type:'RESULT',request_id:r.id,ok:false,error:e.message});}
});
rl.on('close',stop);
