// Compatibility for saved links to the old quota page. Both pages use the same editor.
const $ = id=>document.getElementById(id);
let classId='',quotaEditor;
async function boot(){
  const shell=await hsInitShell('quotas');
  if(!shell.loggedIn){hsRenderLogin($('gate'),boot);return;}
  $('gate').innerHTML='';classId=hsMountClassScope($('taskClassScope'),shell.classes,{onChange:id=>{classId=id;quotaEditor?.load();}});$('wrap').hidden=false;
  quotaEditor=hsMountQuotaForm($('quotaRoot'),{getClassId:()=>classId});
  await quotaEditor.load();
}
boot();