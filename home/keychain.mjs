// Secrets: macOS login Keychain (service "aim2"); on Linux a 0600 file under ~/.aim2/secrets/.
import {execFileSync} from 'node:child_process';import {readFileSync,writeFileSync,mkdirSync,rmSync,existsSync} from 'node:fs';import path from 'node:path';
const KC_TIMEOUT=+(process.env.AIM_KEYCHAIN_TIMEOUT_MS||8000),SVC='aim2',mac=process.platform==='darwin',SD=path.join(process.env.AIM_HOME_DIR||path.join(process.env.HOME,'.aim2'),'secrets');
const lastJson=new Map();
export function getSecret(name){if(!mac){const f=path.join(SD,name+'.json');if(!existsSync(f))return null;const v=JSON.parse(readFileSync(f,'utf8'));lastJson.set(name,JSON.stringify(v));return v;}
  // A stalled Keychain must never freeze the home, and a stall must never look like "no secret" (that would re-pair).
  try{const v=JSON.parse(execFileSync('security',['find-generic-password','-s',SVC,'-a',name,'-w'],{stdio:['ignore','pipe','ignore'],timeout:KC_TIMEOUT}).toString().trim());lastJson.set(name,JSON.stringify(v));return v;}
  catch(e){if(e.status===44)return null;throw new Error('Could not read MIM secret "'+name+'" from the login Keychain ('+(e.code==='ETIMEDOUT'||e.signal?'timed out':'security exit '+(e.status??'?'))+').');}}
export function setSecret(name,value){const j=JSON.stringify(value);if(lastJson.get(name)===j)return;
  if(!mac){mkdirSync(SD,{recursive:true,mode:0o700});writeFileSync(path.join(SD,name+'.json'),j,{mode:0o600});lastJson.set(name,j);return;}
  try{execFileSync('security',['add-generic-password','-U','-s',SVC,'-a',name,'-w',j],{stdio:'ignore',timeout:KC_TIMEOUT});lastJson.set(name,j);}
  catch(e){throw new Error('Could not save MIM secret "'+name+'" to the login Keychain ('+(e.code==='ETIMEDOUT'||e.signal?'timed out':'security exit '+(e.status??'?'))+').');}}
export function delSecret(name){lastJson.delete(name);if(!mac){rmSync(path.join(SD,name+'.json'),{force:true});return;}try{execFileSync('security',['delete-generic-password','-s',SVC,'-a',name],{stdio:'ignore',timeout:KC_TIMEOUT});}catch{}}
