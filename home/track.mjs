// Anonymous product checkpoints. Sends only an event name, app version, OS version and a short error; never handles, messages or codes.
// Install id is a random value in ~/.aim2/install-id shared with the Mac app. Set AIM_NO_TRACK=1 to turn it off.
import {readFileSync,writeFileSync,existsSync} from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';import os from 'node:os';import {httpFetch} from './net.mjs';
const DIR=process.env.AIM_HOME_DIR||path.join(process.env.HOME,'.aim2'),RELAY=process.env.AIM_RELAY||'https://aim2-relay-stage.ian-208.workers.dev';
function installId(){const f=path.join(DIR,'install-id');try{const v=readFileSync(f,'utf8').trim();if(v)return v;}catch{}const v=randomUUID();try{writeFileSync(f,v,{mode:0o600});}catch{}return v;}
function sanitizeErr(err){
  if(!err)return undefined;
  return String(err)
    .replace(/\/Users\/[^/\s"]+/g,'~')
    .replace(/@[a-z0-9_]{3,30}\b/gi,'@_')
    .slice(0,120);
}
const sent=new Set();
function loadDaily(day){
  const f=path.join(DIR,'tracked-daily.json');
  try{const d=JSON.parse(readFileSync(f,'utf8'));return d&&d.day===day&&d.keys?d:{day,keys:{}};}catch{return {day,keys:{}};}
}
function markDaily(day,ev){
  const f=path.join(DIR,'tracked-daily.json');
  const d=loadDaily(day);
  if(d.keys[ev])return false;
  d.keys[ev]=Date.now();
  try{writeFileSync(f,JSON.stringify(d),{mode:0o600});}catch{}
  return true;
}
export function track(ev,{err,once=false}={}){
  if(process.env.AIM_NO_TRACK==='1'||process.env.NODE_TEST_CONTEXT)return Promise.resolve();
  const day=new Date().toISOString().slice(0,10);const k=once?ev:ev+day;
  if(sent.has(k))return Promise.resolve();sent.add(k);
  if(once){const f=path.join(DIR,'tracked.json');let d={};try{d=JSON.parse(readFileSync(f,'utf8'));}catch{}if(d[ev])return Promise.resolve();d[ev]=Date.now();try{writeFileSync(f,JSON.stringify(d),{mode:0o600});}catch{}}
  else if(!markDaily(day,ev))return Promise.resolve();
  return httpFetch(RELAY+'/v2/t',{method:'POST',body:JSON.stringify({id:installId(),ev,v:process.env.AIM_BUILD||'',os:os.release(),err:sanitizeErr(err)}),signal:AbortSignal.timeout(4000)}).catch(()=>{});
}
