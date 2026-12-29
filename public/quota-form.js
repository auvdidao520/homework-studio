// Class default quota editor, used by compose and the legacy standalone URL.
// Never mutate a saved draft's frozen quota snapshot.
function hsMountQuotaForm(root, { getClassId, onChanged=()=>{} }) {
  const field=id=>root.querySelector('#'+id);
  const ids=['totalIn','minIn','maxIn','diffBase','diffMid','diffHard'];
  let epoch=0,loaded=null,saving=false;
  root.innerHTML=`
    <p>当前班级的默认出题规则。仅影响此后创建的草稿，不修改已保存草稿或已发布作业。</p>
    <div class="quota-fields">
      <label>目标题数 <input type="number" id="totalIn" min="1" max="60"></label>
      <label>最少题数 <input type="number" id="minIn" min="1" max="60"></label>
      <label>最多题数 <input type="number" id="maxIn" min="1" max="60"></label>
      <label>基础题数 <input type="number" id="diffBase" min="0" max="60"></label>
      <label>中等题数 <input type="number" id="diffMid" min="0" max="60"></label>
      <label>困难题数 <input type="number" id="diffHard" min="0" max="60"></label>
    </div>
    <p id="typeMixRepair" hidden><button type="button" id="resetTypeMix" disabled>清空异常题型配比</button> <span id="typeMixStatus">旧题型配比无效，请显式清空，再保存班级默认。</span></p>
    <div class="quota-actions"><button id="saveBtn" disabled>保存班级默认</button><span id="quotaErr" class="error" role="alert"></span><span id="quotaSaved" role="status"></span></div>`;
  const busy=state=>{for(const id of ids)field(id).disabled=state;field('saveBtn').disabled=state;field('resetTypeMix').disabled=state;};
  const fill=quotas=>{
    field('totalIn').value=String(quotas.total);
    field('minIn').value=String(quotas.minItems);
    field('maxIn').value=String(quotas.maxItems);
    field('diffBase').value=String(quotas.difficultyMix['基础']??0);
    field('diffMid').value=String(quotas.difficultyMix['中等']??0);
    field('diffHard').value=String(quotas.difficultyMix['困难']??0);
  };
  async function load(){
    const version=++epoch,cid=getClassId();
    loaded=null;busy(true);field('typeMixRepair').hidden=true;field('quotaErr').textContent='';field('quotaSaved').textContent='';
    if(!cid){field('quotaErr').textContent='请先选择班级。';return;}
    try{
      const {quotas,warning,typeMixInvalid}=await hsApi('/api/teacher/quotas?classId='+encodeURIComponent(cid));
      if(version!==epoch||cid!==getClassId())return;
      loaded={cid,quotas,typeMixInvalid:!!typeMixInvalid,resetTypeMix:false};fill(quotas);onChanged(quotas);busy(saving);
      field('typeMixRepair').hidden=!typeMixInvalid;
      field('typeMixStatus').textContent='旧题型配比无效，请显式清空，再保存班级默认。';
      if(warning)field('quotaErr').textContent=warning;
    }catch(e){if(version===epoch)field('quotaErr').textContent='加载失败：'+e.message;}
  }
  field('resetTypeMix').onclick=()=>{
    if(saving||!loaded||loaded.cid!==getClassId()||!loaded.typeMixInvalid)return;
    loaded.resetTypeMix=true;field('typeMixStatus').textContent='已选择清空，保存后生效。';
  };
  field('saveBtn').onclick=async()=>{
    const cid=getClassId(),version=epoch;
    if(saving||!loaded||loaded.cid!==cid)return;
    if(loaded.typeMixInvalid&&!loaded.resetTypeMix){field('quotaErr').textContent='请先明确选择清空异常题型配比，再保存。';return;}
    const num=id=>field(id).value.trim()===''?null:Number(field(id).value);
    const quotas={total:num('totalIn'),minItems:num('minIn'),maxItems:num('maxIn'),
      difficultyMix:{'基础':num('diffBase'),'中等':num('diffMid'),'困难':num('diffHard')},typeMix:loaded.resetTypeMix?{}:(loaded.quotas.typeMix??{})};
    saving=true;busy(true);field('quotaErr').textContent='';field('quotaSaved').textContent='';
    try{
      const result=await hsApi('/api/teacher/quotas',{method:'PUT',body:JSON.stringify({classId:cid,quotas})});
      if(version!==epoch||cid!==getClassId())return;
      loaded={cid,quotas:result.quotas};fill(result.quotas);onChanged(result.quotas);field('typeMixRepair').hidden=true;
      field('quotaSaved').textContent='已保存班级默认。';
    }catch(e){if(version===epoch&&cid===getClassId())field('quotaErr').textContent=e.message;}
    finally{
      saving=false;
      // A -> B -> A while PUT is pending may have loaded A before its commit.
      // Refresh only the active original class; never overwrite the other class.
      if(version!==epoch&&cid===getClassId())await load();
      else if(loaded&&loaded.cid===getClassId())busy(false);
    }
  };
  return {load};
}