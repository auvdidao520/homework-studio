// Local deterministic class routing. No model, external service, or raw identifier routing.
const NUMBER='[0-9零〇一二两三四五六七八九十百千万]+';
const NUMERIC=new RegExp('(?:第\\s*)?('+NUMBER+')\\s*班(?!级)','gu');
const NAMED_END=new RegExp('^(.*?)(?:第)?('+NUMBER+')班$','u');
const CN=new Map([['一',1],['二',2],['两',2],['三',3],['四',4],['五',5],['六',6],['七',7],['八',8],['九',9],['十',10]]);
const numeric=s=>/^\d+$/.test(s)?Number(s):CN.get(s);
const normalize=s=>s.normalize('NFKC');
const compact=s=>normalize(s).replace(/\s+/gu,'');
const escapeRx=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
// Alias mentions need a real left boundary. A known number in a foreign name
// (数学二班, 高三2班, 实验二班) is not treated as an owned short alias.
const boundary=/(?:^|[\s\p{P}\p{S}])$/u;
const lead=/(?:请|给|给到|发给|发送给|对|为|向|帮|让|替|把|找|查|看|问|到|在|从|是|呀|和|及|与|或|以及|还是|改为|切换到|切换至|切至|切换|选择|选|跳到|进入|查看|查找|查询|检查|检索|看看|看一下|看下|分析|讲评|复盘|汇总|总结|统计|针对|关于|对于|发布给|布置给|生成给|处理|关注|负责|读取|展示|显示|列出|选中|指定|不是|不要|不选|别选|别给|排除|除了|并非|非|只看|仅看|仅查|只查|我想了解|了解|想知道|说说|复习|讲讲|讲解|说明|说一下|介绍|问一下|帮我看|核对|核实|比对|比较|看看|检查一下|不要给|别分析|不要涉及|不涉及|不包括)(?:一下|下)?$/u;
function leftOK(s) {const left=s.trimEnd();return boundary.test(left)||lead.test(left);}
const negative=/(?:不是|不要给|不要看|不要分析|不要讲评|不要涉及|不要发给|不要|别分析|别讲评|别选|别给|别发|别查|不涉及|不包括|不选|不查|不看|不发|不针对|不分析|不讲评|不用|不处理|排除|除了|除外|并非|非|避免|取消|跳过)(?:一下|下)?\s*$/u;
const postNegative=/^\s*(?:除外|不选|不要|不查|不分析|不讲评|先不看|先不发|先不处理|先不讲评)/u;
const generic=/(?:这个|那个|哪个|这些|那些|各个|所有|全部|同一个|当前|按|以|每个|一个|多个|什么|几个|不同|任意|每一|同一|某个|本|该|全|同|每|各|某|分|上|下|加|值|排|新|旧|跨|换|调|带|轮|接|交|代|转|留|小|大|中)班$/u;
function exactRx(s){return new RegExp([...compact(s)].map(escapeRx).join('\\s*'),'gu')}

// Slash publishing is a direct legacy mutation and is not a valid unified
// conversation action. Selecting a class is not teacher publication consent.
export function isDirectChatPublication(content){
  return typeof content==='string'&&/^\/assign\s+publish(?:\s|$)/iu.test(normalize(content).trim());
}
export const CHAT_PUBLICATION_CONFIRMATION='请打开对应草稿卡片或组卷工作台，预览收件范围并确认发布。';
export function resolveChatRoute(classes,content){
  const allowed=Array.isArray(classes)?classes.filter(c=>c&&typeof c.id==='string'&&c.id&&typeof c.name==='string'&&c.name.trim()).map(c=>({id:c.id,name:c.name,aiAvailable:!!c.aiAvailable})):[];
  const owned=[...new Map(allowed.map(c=>[c.id,c])).values()];
  const base={classId:null,candidates:[],classes:owned};
  const input=typeof content==='string'?normalize(content):'';
  if(isDirectChatPublication(input))return {...base,status:'ambiguous',message:CHAT_PUBLICATION_CONFIRMATION};
  // A bare publication command has no stable object across a unified timeline.
  // Require the actual class/draft to be specified or its own confirmation card.
  if(/^(?:(?:请|帮我|现在|直接|那就|可以|就|麻烦你|麻烦)\s*)*(?:确认发布|发布|发下去|发吧|发布作业|发布吧|确认分发|分发|发)\s*(?:吧|一下)?[。！!？?\s]*$/u.test(input.trim()))
    return {...base,status:'ambiguous',message:'请明确要发布的班级和草稿，或使用对应草稿卡片的确认操作。'};
  // Explicit plural targets are not merely a missing target. A single-class
  // confirmation cannot silently override an instruction addressed to many classes.
  if(/(?:所有|全部|各个|每个|每一个|多个|不同|各|十个|10个|两个|两班|各班|每班|[2-9]个)\s*班(?:级)?/u.test(input)||/(?:每班|各班|两班)/u.test(input))
    return {...base,status:'ambiguous',message:'本次任务只能操作一个班级，请将多班级任务拆开并明确一个本人班级。'};
  const byId=new Map(owned.map(c=>[c.id,c]));
  const mentions=[];
  const numericClasses=owned.map(c=>{
    const m=NAMED_END.exec(compact(c.name));
    return {c,prefix:m?.[1]??null,n:m?numeric(m[2]):undefined};
  });
  const push=(start,end,ids)=>{
    const prev=input.slice(0,start),next=input.slice(end);
    mentions.push({start,end,ids:[...new Set(ids)],neg:negative.test(prev)||postNegative.test(next)});
  };
  // Exact complete owned names take precedence over short aliases. Boundary
  // checks also prevent matching an owned name inside a longer unknown name.
  const exactMatches=[];
  for(const c of owned){
    for(const m of input.matchAll(exactRx(c.name))){
      const start=m.index,end=start+m[0].length;
      if(leftOK(input.slice(0,start))&&!/^(?:级|[0-9零〇一二两三四五六七八九十百千万]+班)/u.test(input.slice(end))){
        exactMatches.push({start,end,id:c.id});
      }
    }
  }
  // Prefer maximal span; multiple IDs with the same exact name remain ambiguous.
  for(const x of exactMatches.filter(x=>!exactMatches.some(y=>y.start<=x.start&&y.end>=x.end&&(y.start<x.start||y.end>x.end)))){
    if(mentions.some(m=>m.start===x.start&&m.end===x.end)){const hit=mentions.find(m=>m.start===x.start&&m.end===x.end);if(!hit.ids.includes(x.id))hit.ids.push(x.id);continue;}
    push(x.start,x.end,[x.id]);
  }
  for(const m of input.matchAll(NUMERIC)){
    const end=m.index+m[0].length;
    if(mentions.some(x=>x.start<=m.index&&x.end>=end))continue;
    const n=numeric(m[1]),prefix=input.slice(0,m.index),qualified=[];
    for(const row of numericClasses){
      if(row.n!==n||!row.prefix)continue;
      const tail=new RegExp(exactRx(row.prefix).source+'\\s*$','u').exec(prefix);
      if(tail&&leftOK(prefix.slice(0,tail.index)))qualified.push({index:tail.index,id:row.c.id});
    }
    if(qualified.length){
      const start=Math.min(...qualified.map(r=>r.index));
      push(start,end,qualified.filter(x=>x.index===start).map(x=>x.id));continue;
    }
    if(n>=1&&n<=10&&leftOK(prefix)){
      push(m.index,end,numericClasses.filter(row=>row.n===n).map(row=>row.c.id));continue;
    }
    // An explicit unknown number or foreign qualifier must not be ignored.
    push(m.index,end,[]);
  }
  // Detect additional human-written nonnumeric class names without leaking
  // them in the response. Ordinary references to a class are not names.
  for(const m of input.matchAll(/班(?!级|主任|干部|长|车|组|会|次|表|别)/gu)){
    const end=m.index+1;
    if(mentions.some(x=>x.start<=m.index&&x.end>=end))continue;
    const left=input.slice(0,end);
    const chunk=(left.match(/[\p{L}\p{N}_-]+班$/u)||[])[0];
    if(!chunk||generic.test(chunk)||/^(?:班|按班|以班|每个班|一个班|多个班|什么班|请问班)$/u.test(chunk))continue;
    // A nonnumeric opaque label ending in 班 is a mention, not an alias;
    // do not guess from arbitrary text such as 班级, 全班 or 班主任.
    push(end-chunk.length,end,[]);
  }
  mentions.sort((a,b)=>a.start-b.start);
  const ids=[...new Set(mentions.flatMap(m=>m.ids))];
  const candidates=ids.map(id=>byId.get(id)).filter(Boolean);
  const finish=(status,message,classId=null)=>({...base,status,classId,candidates,message});
  if(!mentions.length)return finish('needs_class','请先明确要操作哪个班级。');
  const unknown=mentions.some(m=>!m.ids.length);
  const conflict=mentions.some(m=>m.neg||m.ids.length>1)||ids.length>1;
  // A known mention plus an unowned/unknown one is ambiguous, never route.
  if(conflict||(unknown&&ids.length))return finish('ambiguous','检测到多个、否定或不明确的班级，请只指定一个本人班级。');
  if(unknown)return finish('unknown','未找到所指定的本人班级，请选择已有班级。');
  if(ids.length!==1)return finish('needs_class','请先明确要操作哪个班级。');
  return finish('resolved','已明确班级。',ids[0]);
}
