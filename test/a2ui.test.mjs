import test from 'node:test';
import assert from 'node:assert/strict';
import {CATALOG_ID,validateA2UI,parseA2UIReply,requestA2UI,toolA2UI} from '../src/a2ui.mjs';
const c=(components,dataModel={})=>({version:'1.0',createSurface:{surfaceId:'view',catalogId:CATALOG_ID,components,dataModel}});
const txt=(text='a')=>({id:'root',component:'Text',text});
const wrap=messages=>JSON.stringify({type:'homework.a2ui',version:1,text:'fallback',messages});
test('official v1.0 batched updates and separately bound data normalize to complete snapshots',()=>{
 const a=c([{id:'root',component:'Column',children:['metric','table']},{id:'metric',component:'Metric',label:'数量',value:{'@path':'/count'}},{id:'table',component:'Table',columns:[{label:'名称',key:'name'}],rows:{'@path':'/rows'}}],{count:2,rows:[{name:'A'}]});
 const update={version:'1.0',updateDataModel:{surfaceId:'view',path:'/count',value:3}};
 const replace={version:'1.0',updateComponents:{surfaceId:'view',components:[{id:'metric',component:'Metric',label:'新数量',value:{'@path':'/count'}}]}};
 const result=validateA2UI([a,update,replace]);
 assert.equal(result.length,1);assert.equal(result[0].createSurface.dataModel.count,3);
 assert.equal(result[0].createSurface.components[1].label,'新数量');
 assert.equal(parseA2UIReply(wrap([a,update,replace])).messages.length,1);
});
test('fail closed on unknown component/fields, unsafe binding, remote functions, cycles, duplicate IDs and oversized payload',()=>{
 const invalid=[
  c([{id:'root',component:'Button',action:{event:{name:'publish'}}}]),
  c([{...txt(),url:'https://example.com'}]),
  c([txt({'@call':'openUrl'})]),c([txt({'@path':'/constructor'})],{constructor:'x'}),c([txt({'@path':'/notExisting'})]),
  c([txt('<script>alert(1)</script>')]),c([txt('javascript:foo')]),c([txt('${foo}')]),
  c([{id:'root',component:'Row',children:['root']}]),c([txt(),txt()]),c([txt(),{id:'unused',component:'Text',text:'x'}]),
  c([{id:'root',component:'Row',children:['missing']}]),
  {...c([txt()]),version:'0.9'}, {version:'1.0',callRendererFunction:{functionCallId:'x',callFunction:{'@call':'openUrl'}}},
  {version:'1.0',createSurface:{...c([txt()]).createSurface,catalogId:'https://evil.invalid'}},
  {version:'1.0',createSurface:{...c([txt()]).createSurface,sendDataModel:true}},
  c([txt('a'.repeat(2100))]),
 ];
 for(const m of invalid){assert.throws(()=>validateA2UI([m]));assert.equal(parseA2UIReply(wrap([m])).messages,null);}
 const badUpdate={version:'1.0',updateDataModel:{surfaceId:'view',path:'/__proto__',value:{x:'evil'}}};
 assert.throws(()=>validateA2UI([c([txt()]),badUpdate]));
 assert.throws(()=>validateA2UI([c([txt()]),{version:'1.0',updateComponents:{surfaceId:'foreign',components:[txt()]}}]));
 assert.throws(()=>validateA2UI([c([txt()]),{version:'1.0',updateComponents:{surfaceId:'view',components:[{id:'root',component:'Button',action:{event:{name:'publish'}}}]}},{version:'1.0',updateComponents:{surfaceId:'view',components:[txt()]} }]));
 assert.equal(parseA2UIReply('ordinary'),null);assert.equal(parseA2UIReply(wrap([c([txt()])])).text,'fallback');
 assert.equal(requestA2UI('普通回复'),'普通回复');assert.match(requestA2UI('请用图表展示'),/homework.a2ui/);
});
test('platform tool conversion is structured and rejects invalid/fake values',()=>{
 const value=toolA2UI(JSON.stringify({tool:'homework_build',action:'search_bank',result:{availableByDifficulty:{基础:4,中等:8,困难:8}}}));
 assert.deepEqual(value[0].createSurface.components.at(-1).items.map(x=>x.value),[4,8,8]);
 assert.equal(toolA2UI(JSON.stringify({tool:'homework_build',action:'search_bank',result:{availableByDifficulty:{基础:-1,中等:8,困难:8}}})),null);
 assert.equal(toolA2UI(JSON.stringify({tool:'homework_assign',action:'publish',result:{draftId:'x'}})),null);
});

test('omitted defaults are valid; explicit null path/dataModel and malformed deletes are rejected',()=>{
 const {dataModel,...withoutData}=c([txt()]).createSurface;
 assert.deepEqual(validateA2UI([{version:'1.0',createSurface:withoutData}])[0].createSurface.dataModel,{});
 const root={version:'1.0',updateDataModel:{surfaceId:'view',value:{name:'new'}}};
 assert.deepEqual(validateA2UI([c([txt()]),root])[0].createSurface.dataModel,{name:'new'});
 const badData={version:'1.0',createSurface:{...withoutData,dataModel:null}};
 const badPath={...root,updateDataModel:{...root.updateDataModel,path:null}};
 const badDelete={version:'1.0',deleteSurface:{surfaceId:null}};
 for(const stream of [[badData],[c([txt()]),badPath],[c([txt()]),badDelete]]){
   assert.throws(()=>validateA2UI(stream));assert.deepEqual(parseA2UIReply(wrap(stream)),{text:'fallback',messages:null});
 }
 const unknown={version:'1.0',deleteSurface:{surfaceId:'unknown'}};
 assert.deepEqual(validateA2UI([c([txt()]),unknown,unknown]),validateA2UI([c([txt()])]));
 const deleted={version:'1.0',deleteSurface:{surfaceId:'view'}};
 assert.throws(()=>validateA2UI([c([txt()]),deleted,deleted]),'empty batch has no displayable surface');
 assert.deepEqual(validateA2UI([c([txt()]),deleted,deleted,c([txt()])]),validateA2UI([c([txt()])]));
});
