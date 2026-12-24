// Compatibility for saved links to the old quota page. Both pages use the same editor.
const $ = id=>document.getElementById(id);
let classId=hsClassId(),quotaEditor;
async function boot(){
  const shell=await hsInitShell('quotas',{onClassChange:id=>{classId=id;quotaEditor?.load();}});
  if(!shell.loggedIn){hsRenderLogin($('gate'),boot);return;}
  $('gate').innerHTML='';classId=shell.classId||'';$('wrap').hidden=false;
  quotaEditor=hsMountQuotaForm($('quotaRoot'),{getClassId:()=>classId});
  await quotaEditor.load();
}
boot();