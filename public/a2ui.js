/* A restricted, local renderer for Homework Studio's A2UI 1.0 catalog.
   It interprets data, not markup/code. No network, URLs or arbitrary functions.
   An optional message action callback only receives persisted component IDs. */
(() => {
  'use strict';
  const CATALOG = 'https://homework-studio.local/a2ui/v1/catalog';
  const MAX_COMPONENTS=64,MAX_MESSAGES=12,MAX_DEPTH=8,MAX_SURFACES=3,MAX_ROWS=64,MAX_TEXT=2000;
  const blocked = new Set(['__proto__','constructor','prototype']);
  const owns = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
  const rec = o => !!o && Object.prototype.toString.call(o)==='[object Object]';
  const check = (condition) => { if(!condition) throw Error('Unsupported or invalid A2UI message'); };
  const id = s => typeof s==='string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s) && !blocked.has(s);
  const string = x => typeof x==='string' && x.length<=MAX_TEXT;
  const buttonText=x=>typeof x==='string'&&x.length<=200&&x===x.trim()&&!!x&&!x.startsWith('/')&&!/(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:|data:|javascript:|[<>]|\$\{|[\u0000-\u001f\u007f])/i.test(x);
  const scalar = x => x===null || string(x) || typeof x==='boolean' || (typeof x==='number' && Number.isFinite(x)&&Math.abs(x)<=1e12);
  function copy(x, depth=0, budget={n:0}){
    check(++budget.n<=16000 && depth<=24);
    if(scalar(x))return x;
    if(Array.isArray(x)){check(x.length<=MAX_ROWS);return x.map(y=>copy(y,depth+1,budget));}
    check(rec(x));const out=Object.create(null);
    for(const k of Object.keys(x)){check(k.length<=MAX_TEXT&&!blocked.has(k));out[k]=copy(x[k],depth+1,budget);}
    return out;
  }
  function pointer(path){
    check(string(path) && path.length<=256 && path.startsWith('/'));
    if(path==='/')return [];
    const parts=path.slice(1).split('/');
    check(parts.length<=8);
    return parts.map(p=>{check(id(p));return p;});
  }
  const isBinding=x=>rec(x)&&Object.keys(x).length===1&&owns(x,'@path');
  function binding(x,allow){if(isBinding(x)){pointer(x['@path']);return true;}return allow(x);}
  function value(model,x){
    if(!isBinding(x))return x;let cur=model;
    for(const k of pointer(x['@path'])){if(!cur||typeof cur!=='object'||!owns(cur,k))return undefined;cur=cur[k];}
    return cur;
  }
  function setValue(root,path,newVal){
    const keys=pointer(path);
    if(!keys.length){check(rec(newVal));return copy(newVal);}
    let cur=root;
    for(const k of keys.slice(0,-1)){check(rec(cur)||Array.isArray(cur));if(Array.isArray(cur))check(/^(0|[1-9]\d*)$/.test(k)&&Number(k)<MAX_ROWS);
      if(!owns(cur,k))cur[k]=Object.create(null);cur=cur[k];}
    const k=keys.at(-1);check(rec(cur)||Array.isArray(cur));
    if(Array.isArray(cur)){check(/^(0|[1-9]\d*)$/.test(k)&&Number(k)<=cur.length&&Number(k)<MAX_ROWS);if(newVal===null){if(Number(k)<cur.length)cur.splice(Number(k),1);}else cur[k]=copy(newVal);}
    else if(newVal===null)delete cur[k];else cur[k]=copy(newVal);
    return root;
  }
  const enums=(x,a)=>x===undefined||a.includes(x);
  const children=a=>Array.isArray(a)&&a.length>0&&a.length<=32&&a.every(id)&&new Set(a).size===a.length;
  const label=x=>binding(x,string);
  const subvalue=x=>binding(x,v=>typeof v==='number'&&Number.isFinite(v)||string(v));
  const properties={
    Text:['text','variant'],Row:['children','align','justify'],Column:['children','align','justify'],Card:['child'],
    Divider:['axis'],Metric:['label','value'],Badge:['text'],BarChart:['label','items'],Table:['columns','rows'],
    Disclosure:['label','child'],List:['children'],Button:['label','action']
  };
  function barItems(a){return Array.isArray(a)&&a.length<=16&&a.every(v=>rec(v)&&Object.keys(v).every(k=>['label','value'].includes(k))&&string(v.label)&&typeof v.value==='number'&&Number.isFinite(v.value)&&v.value>=0&&v.value<=1e12);}
  function tableRows(a){return Array.isArray(a)&&a.length<=32&&a.every(v=>rec(v)&&Object.values(v).every(scalar));}
  function validateComponent(c){
    check(rec(c)&&id(c.id)&&typeof c.component==='string'&&owns(properties,c.component));
    check(Object.keys(c).every(k=>['id','component',...properties[c.component]].includes(k)));
    switch(c.component){
      case 'Text':check(label(c.text)&&enums(c.variant,['h1','h2','h3','h4','h5','body','caption','label']));break;
      case 'Row':case 'Column':case 'List':check(children(c.children)&&enums(c.align,['start','center','end','stretch','spaceBetween','spaceAround','spaceEvenly'])&&enums(c.justify,['start','center','end','stretch','spaceBetween','spaceAround','spaceEvenly']));break;
      case 'Card':check(id(c.child));break;
      case 'Disclosure':check(id(c.child)&&label(c.label));break;
      case 'Divider':check(enums(c.axis,['horizontal','vertical']));break;
      case 'Metric':check(label(c.label)&&subvalue(c.value));break;
      case 'Badge':check(label(c.text));break;
      case 'Button':check(buttonText(c.label)&&rec(c.action)&&Object.keys(c.action).length===2&&c.action.type==='message'&&c.action.content===c.label);break;
      case 'BarChart':check(label(c.label)&&binding(c.items,barItems));break;
      case 'Table':check(Array.isArray(c.columns)&&c.columns.length>0&&c.columns.length<=8&&c.columns.every(v=>rec(v)&&Object.keys(v).every(k=>['label','key'].includes(k))&&string(v.label)&&id(v.key))&&new Set(c.columns.map(v=>v.key)).size===c.columns.length&&binding(c.rows,tableRows));break;

    }
  }
  function validateGraph(s,complete=false){
    check(s.components.size<=MAX_COMPONENTS);const reached=new Set(),active=new Set();
    function visit(k,depth){
      check(depth<=MAX_DEPTH&&!active.has(k)&&!reached.has(k));const c=s.components.get(k);
      if(!c){check(!complete);return;} // A streaming root may reference a component that has not arrived yet.
      reached.add(k);active.add(k);for(const child of (c.children|| (c.child?[c.child]:[])))visit(child,depth+1);
      active.delete(k);
    }
    if(s.components.has('root'))visit('root',0);
    if(complete)check(s.components.has('root')&&reached.size===s.components.size);
    // Detect cycles and multiple ownership also off-root; no hidden forbidden component references.
    const visiting=new Set(),done=new Set(),parents=new Set();
    function verify(k,d){check(d<=MAX_DEPTH&&!visiting.has(k));if(done.has(k))return;const c=s.components.get(k);if(!c)return;
      visiting.add(k);for(const ch of (c.children||(c.child?[c.child]:[]))){check(ch!=='root'&&!parents.has(ch));parents.add(ch);verify(ch,d+1);}visiting.delete(k);done.add(k);}
    for(const k of s.components.keys())verify(k,0);
    copy(s.model); // total model size/depth checked on every incremental write
  }
  function componentUpdates(s,list){
    check(Array.isArray(list)&&list.length<=MAX_COMPONENTS);
    const seen=new Set();for(const c of list){validateComponent(c);check(!seen.has(c.id));seen.add(c.id);s.components.set(c.id,c);}
  }
  function apply(states,raw){
    const m=copy(raw);check(rec(m)&&m.version==='1.0'&&Object.keys(m).length===2);
    const type=Object.keys(m).find(k=>k!=='version');check(['createSurface','updateComponents','updateDataModel','deleteSurface'].includes(type));
    const p=m[type];check(rec(p)&&id(p.surfaceId));
    if(type==='createSurface'){
      check(Object.keys(p).every(k=>['surfaceId','catalogId','components','dataModel','sendDataModel'].includes(k))&&p.catalogId===CATALOG&&(p.sendDataModel===undefined||p.sendDataModel===false)&&!states.has(p.surfaceId)&&states.size<MAX_SURFACES);
      const s={components:new Map(),model:p.dataModel===undefined?Object.create(null):p.dataModel};check(rec(s.model));
      if(p.components!==undefined)componentUpdates(s,p.components);validateGraph(s);states.set(p.surfaceId,s);return;
    }
    if(type==='deleteSurface'){check(Object.keys(p).length===1);states.delete(p.surfaceId);return;}
    const s=states.get(p.surfaceId);check(!!s);
    if(type==='updateComponents'){check(Object.keys(p).every(k=>['surfaceId','components'].includes(k)));componentUpdates(s,p.components);}
    else{check(Object.keys(p).every(k=>['surfaceId','path','value'].includes(k))&&owns(p,'value'));s.model=setValue(s.model,owns(p,'path')?p.path:'/',p.value);}
    validateGraph(s);
  }
  const el=(name,cls,text)=>{const n=document.createElement(name);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
  const asText=x=>scalar(x)&&x!==null?String(x):'';
  function renderSurface(s,source,serial,surfaceId,actions){
    const frame=el('section','a2ui-surface');frame.setAttribute('aria-label',source==='tool'?'结构化工具结果':'AI 生成的交互界面');
    frame.appendChild(el('div','a2ui-source',source==='agent'?'AI 生成建议 · 非权威数据，请核实':'平台工具结果'));
    if(!s.components.has('root'))return null;
    function read(v){return value(s.model,v);}
    function text(v){return asText(read(v));}
    function node(k,depth=0){
      if(depth>MAX_DEPTH)return null;const c=s.components.get(k);if(!c)return null;
      let n; const add=(target,keys)=>{for(const key of keys){const item=node(key,depth+1);if(item)target.appendChild(item);}};
      switch(c.component){
        case 'Text':n=el(/^h[1-5]$/.test(c.variant||'')?'h'+Math.min(5,Number(c.variant.slice(1))+1):'p','a2ui-text a2ui-'+(c.variant||'body'),text(c.text));break;
        case 'Row':case 'Column':case 'List':{
          n=el(c.component==='List'?'ul':'div','a2ui-'+c.component.toLowerCase());
          if(c.align)n.style.alignItems=({start:'flex-start',end:'flex-end',center:'center',stretch:'stretch'})[c.align];
          if(c.justify)n.style.justifyContent=({start:'flex-start',end:'flex-end',center:'center',spaceBetween:'space-between',spaceAround:'space-around',spaceEvenly:'space-evenly'})[c.justify];
          if(c.component==='List'){for(const child of c.children){const li=el('li');add(li,[child]);n.appendChild(li);}}else add(n,c.children);break;}
        case 'Card':n=el('section','a2ui-card');add(n,[c.child]);break;
        case 'Divider':n=el('hr','a2ui-divider'+(c.axis==='vertical'?' a2ui-vertical':''));break;
        case 'Metric':n=el('div','a2ui-metric');n.appendChild(el('div','a2ui-metric-label',text(c.label)));n.appendChild(el('strong','a2ui-metric-value',text(c.value)));break;
        case 'Badge':n=el('span','a2ui-badge',text(c.text));break;
        case 'Button':{
          n=el('button','a2ui-action-button',c.label);n.type='button';
          const used=Array.isArray(actions?.used)&&actions.used.some(x=>x.surfaceId===surfaceId&&x.componentId===c.id);
          const enabled=source==='agent'&&actions?.enabled===true&&typeof actions.onAction==='function';
          n.disabled=!enabled||used;
          if(used){n.textContent=c.label+'（已发送）';n.setAttribute('data-action-state','sent');}
          if(enabled&&!used)n.onclick=async()=>{
            if(n.disabled)return;
            n.disabled=true;n.setAttribute('aria-busy','true');
            n.textContent=c.label+'（发送中…）';
            let outcome;
            try{outcome=await actions.onAction({surfaceId,componentId:c.id});}catch{outcome={uncertain:true};}
            n.removeAttribute('aria-busy');
            if(outcome?.ok){n.textContent=c.label+'（已发送）';n.setAttribute('data-action-state','sent');}
            else if(outcome?.uncertain){n.textContent=c.label+'（结果待核实）';n.setAttribute('data-action-state','uncertain');}
            else if(outcome?.retry){n.textContent=c.label;n.disabled=false;}
            else{n.textContent=c.label+'（不可用）';n.setAttribute('data-action-state','rejected');}
          };
          break;}

        case 'Disclosure':n=el('details','a2ui-disclosure');n.appendChild(el('summary','',text(c.label)));add(n,[c.child]);break;
        case 'Table':{
          n=el('div','a2ui-table-scroll');n.tabIndex=0;n.setAttribute('aria-label','数据表（可横向滚动）');const table=el('table','a2ui-table'),head=el('thead'),tr=el('tr');
          for(const col of c.columns){const th=el('th','',col.label);th.scope='col';tr.appendChild(th);}head.appendChild(tr);table.appendChild(head);const body=el('tbody');const rows=read(c.rows);
          if(rows!==undefined)check(tableRows(rows));
          table.appendChild(body);n.appendChild(table);
          const data=rows||[],perPage=10,total=Math.max(1,Math.ceil(data.length/perPage));let page=1;
          const controls=el('nav','a2ui-pager');controls.setAttribute('aria-label','表格分页');
          const status=el('span','a2ui-page-status');status.setAttribute('aria-live','polite');
          function showPage(p){
            page=Math.min(total,Math.max(1,p));body.replaceChildren();
            for(const row of data.slice((page-1)*perPage,page*perPage)){
              const tr=el('tr');for(const col of c.columns)tr.appendChild(el('td','',asText(owns(row,col.key)?row[col.key]:null)));body.appendChild(tr);
            }
            status.textContent=data.length+' 行 · '+page+'/'+total;
            prev.disabled=page===1;next.disabled=page===total;
          }
          const prev=el('button','a2ui-page-button','上一页'),next=el('button','a2ui-page-button','下一页');
          prev.type=next.type='button';prev.onclick=()=>showPage(page-1);next.onclick=()=>showPage(page+1);
          showPage(1);if(total>1){controls.append(prev,status,next);n.appendChild(controls);}break;}
        case 'BarChart':{
          n=el('figure','a2ui-chart');n.appendChild(el('figcaption','',text(c.label)));const rows=read(c.items);
          if(rows!==undefined)check(barItems(rows));const max=Math.max(1,...(rows||[]).map(r=>Math.abs(r.value)));
          for(const r of rows||[]){const row=el('div','a2ui-bar-row');const name=el('span','a2ui-bar-label',r.label);const track=el('span','a2ui-bar-track');track.setAttribute('aria-hidden','true');const fill=el('span','a2ui-bar-fill');fill.style.width=(Math.abs(r.value)/max*100)+'%';track.appendChild(fill);row.appendChild(name);row.appendChild(track);row.appendChild(el('span','a2ui-bar-value',String(r.value)));n.appendChild(row);}break;}

      }
      if(n)n.setAttribute('data-a2ui-id',c.id);return n;
    }
    const root=node('root');if(!root)return null;frame.appendChild(root);return frame;
  }
  let serial=0;
  // Each renderer belongs to exactly one persisted history message; no global surface registry.
  // Batch application is transactional. Invalid input never partially changes existing DOM.
  window.hsCreateA2uiRenderer=function(host,source,actions){
    check(source==='agent'||source==='tool');let states=new Map();
    return { update(batch,{complete=false}={}){
      try{
        check(Array.isArray(batch)&&batch.length<=MAX_MESSAGES&&batch.length>0);
        check(new TextEncoder().encode(JSON.stringify(batch)).length<=32768);
        const next=new Map(Array.from(states,([k,s])=>[k,{components:new Map(s.components),model:copy(s.model)}]));
        for(const msg of batch)apply(next,msg);
        const rendered=[];for(const [key,s] of next){if(complete)validateGraph(s,true);const frame=renderSurface(s,source,++serial,key,actions);if(frame){frame.setAttribute('data-a2ui-surface',key);rendered.push(frame);}}
        host.replaceChildren(...rendered);states=next;return {ok:true,visible:rendered.length>0};
      }catch{return {ok:false,visible:false};}
    }};
  };
  window.hsRenderA2ui=function(batch,source,actions){
    if(!Array.isArray(batch)||!['agent','tool'].includes(source))return null;
    const host=el('div','a2ui-host');const result=window.hsCreateA2uiRenderer(host,source,actions).update(batch,{complete:true});
    return result.ok&&result.visible?host:null;
  };
})();

