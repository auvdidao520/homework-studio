// Deployment-only account management capability, deliberately independent of
// role-based classroom access and the shared Agent connector.
import {openSync,readFileSync,fstatSync,closeSync,constants} from 'node:fs';
import {dirname,join} from 'node:path';

export const ADMIN_CONFIG_KEY='HS_TEACHER_ACCOUNT_ADMINS';
export function loadTeacherAccountAdminIds(db){
  const dbPath=db.location?.('main');
  if(!dbPath)return []; // in-memory database has no trusted deployment file
  const configPath=join(dirname(dbPath),'service.json');
  let fd;
  try{fd=openSync(configPath,constants.O_RDONLY|(constants.O_NOFOLLOW??0));}
  catch(e){if(e.code==='ENOENT')return [];throw new Error('Teacher account admin configuration could not be opened securely');}
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size>65536||(stat.mode&0o777)!==0o600)
      throw new Error('Teacher account admin configuration must be a private regular file (0600)');
    let config;
    try{config=JSON.parse(readFileSync(fd,'utf8'));}catch{throw new Error('Invalid teacher account admin configuration');}
    if(!config||typeof config!=='object'||Array.isArray(config))throw new Error('Invalid teacher account admin configuration');
    return Object.hasOwn(config,ADMIN_CONFIG_KEY)?config[ADMIN_CONFIG_KEY]:[];
  }finally{closeSync(fd);}
}
export function createTeacherAccountAdminCapability(db,ids=[]){
  if(!Array.isArray(ids)||ids.length>64||new Set(ids).size!==ids.length||
      ids.some(id=>typeof id!=='string'||!/^[-_a-zA-Z0-9]{1,128}$/.test(id)))
    throw new Error('HS_TEACHER_ACCOUNT_ADMINS must be an array of distinct teacher IDs');
  const lookup=db.prepare("SELECT 1 FROM users WHERE id=? AND role='teacher'");
  if(ids.some(id=>!lookup.get(id)))throw new Error('HS_TEACHER_ACCOUNT_ADMINS contains an unknown or non-teacher ID');
  const allowed=new Set(ids);
  return user=>user?.role==='teacher'&&allowed.has(user.id)&&!!lookup.get(user.id);
}
