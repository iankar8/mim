// Two-phase quiet auto-update:
// 1. Hourly, verify the Ed25519-signed manifest, download + sha256-verify the package, and stage it into <appDir>/staged/<version>/
//    without touching or interrupting the running app or daemon.
// 2. Apply silently only when it won't annoy the user:
//    - on app quit (relaunch: false), or when AIM.app isn't running
//    - overnight (default 2:00–5:00 AM local time) once macOS HID idle >= 10 min and no agents are working (background relaunch via `open -g -a`)
//    - fallback if staged >= 24h (e.g. Mac slept through the night) once user is idle >= 30 min and no agents are working
//    - or immediately when the user clicks "Restart to update MIM"
import {createPublicKey,verify,createHash} from 'node:crypto';
import {writeFileSync,readFileSync,existsSync,mkdirSync,rmSync,renameSync,accessSync,constants} from 'node:fs';
import * as fsp from 'node:fs/promises';
import {execFile,execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

export const VERSION=process.env.AIM_BUILD||'dev';
const PUB=createPublicKey({key:Buffer.from('MCowBQYDK2VwAyEAPtgz4G4WYInQRhxEtlYfhkditSnRP5oxpHTTBZIPYL0=','base64'),format:'der',type:'spki'});
const execFileAsync=(cmd,args)=>new Promise((ok,no)=>execFile(cmd,args,(e,out)=>e?no(e):ok(out)));
const readJsonSafe=f=>{try{return JSON.parse(readFileSync(f,'utf8'));}catch{return null;}};

export function verifyManifest(m){const {sig,...rest}=m;const body=JSON.stringify(rest);return !!sig&&verify(null,Buffer.from(body),PUB,Buffer.from(sig,'base64'));}
function isWritableDir(dir){try{accessSync(dir,constants.W_OK);return true;}catch{return false;}}

export function sanitizeAnnouncement(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const id=typeof raw.id==='string'?raw.id.trim():'';
  const title=typeof raw.title==='string'?raw.title.trim().slice(0,120):'';
  const body=typeof raw.body==='string'?raw.body.trim().slice(0,300):'';
  if(!/^[a-zA-Z0-9_-]{2,64}$/.test(id)||!title||!body)return null;
  const out={id,title,body};
  if(typeof raw.url==='string'&&/^https:\/\/[^\s]{4,300}$/.test(raw.url.trim()))out.url=raw.url.trim();
  return out;
}

function loadAnnState(dataDir){
  const j=readJsonSafe(path.join(dataDir,'seen-announcements.json'));
  if(!j)return {seen:[],dismissed:[],active:null};
  return {
    seen:Array.isArray(j.seen)?j.seen.filter(x=>typeof x==='string').slice(-50):[],
    dismissed:Array.isArray(j.dismissed)?j.dismissed.filter(x=>typeof x==='string').slice(-50):[],
    active:sanitizeAnnouncement(j.active),
  };
}

function saveAnnState(dataDir,st){
  const f=path.join(dataDir,'seen-announcements.json');
  mkdirSync(dataDir,{recursive:true,mode:0o700});
  const tmp=`${f}.tmp.${process.pid}`;
  writeFileSync(tmp,JSON.stringify(st,null,1),{mode:0o600});
  renameSync(tmp,f);
}

export function getActiveAnnouncement({dataDir}={}){
  if(!dataDir)return null;
  const st=loadAnnState(dataDir);
  if(!st.active||st.dismissed.includes(st.active.id))return null;
  return st.active;
}

export function processAnnouncement({announcement,dataDir,notify=()=>{},log=()=>{}}={}){
  const a=sanitizeAnnouncement(announcement);
  if(!a||!dataDir)return {active:getActiveAnnouncement({dataDir}),fired:false};
  const st=loadAnnState(dataDir);
  if(st.dismissed.includes(a.id)){
    if(st.active?.id===a.id){st.active=null;saveAnnState(dataDir,st);}
    return {active:null,fired:false};
  }
  const firstTime=!st.seen.includes(a.id);
  if(firstTime)st.seen=[...st.seen,a.id].slice(-50);
  st.active=a;
  saveAnnState(dataDir,st);
  if(firstTime){
    notify('ann_'+a.id,a.title,a.body);
    log({outcome:'announcement_shown',id:a.id});
  }
  return {active:a,fired:firstTime};
}

export function dismissAnnouncement({id,dataDir,log=()=>{}}={}){
  if(!dataDir)return {ok:false};
  const st=loadAnnState(dataDir);
  const target=typeof id==='string'&&id.trim()?id.trim():st.active?.id;
  if(!target)return {ok:true,dismissed:null};
  if(!st.seen.includes(target))st.seen=[...st.seen,target].slice(-50);
  if(!st.dismissed.includes(target))st.dismissed=[...st.dismissed,target].slice(-50);
  if(st.active?.id===target)st.active=null;
  saveAnnState(dataDir,st);
  log({outcome:'announcement_dismissed',id:target});
  return {ok:true,dismissed:target};
}

// HID idle seconds. Narrow query (~4 KB vs ~300 KB for the whole registry walk); falls back to the full query (sticky) if a Mac's
// narrow output lacks HIDIdleTime. Only passive notification callers opt into sharing a sample.
export function createIdleReader({bin='/usr/sbin/ioreg',ttlMs=0,now=()=>performance.now(),platform=process.platform}={}){
  let memo=null,inflight=null,narrowOk=true,seq=0;
  const run=args=>new Promise(res=>{
    execFile(bin,args,{encoding:'utf8',timeout:3000},(err,out)=>{
      if(err)return res(null);
      const m=/"HIDIdleTime"\s*=\s*(\d+)/.exec(String(out||''));
      res(m?Math.floor(Number(m[1])/1e9):null);
    });
  });
  const FULL=['-c','IOHIDSystem'],NARROW=['-r','-c','IOHIDSystem','-d','1'];
  const read=async()=>{
    if(!narrowOk)return run(FULL);
    const v=await run(NARROW);if(v!==null)return v;
    const f=await run(FULL);if(f!==null)narrowOk=false;
    return f;
  };
  return function getIdleSeconds(){
    if(platform!=='darwin')return Promise.resolve(null);
    // A keypress resets the idle clock immediately. Updates, deferred tasks and project
    // sync must take a fresh sample even if an earlier call is still running.
    if(ttlMs<=0)return read().catch(()=>null);
    // Samples are stamped at spawn start. Share one (memo or still-running) only if it started < ttlMs ago;
    // a slow probe from before the user came back must not answer later callers.
    const t=now(),young=s=>s&&t-s.at>=0&&t-s.at<ttlMs;
    if(young(memo))return Promise.resolve(memo.v);
    if(young(inflight))return inflight.p;
    const probe={at:t,n:++seq};
    probe.p=read().catch(()=>null).then(v=>{
      if(!memo||memo.n<probe.n)memo={v,at:probe.at,n:probe.n};// a late, older probe never displaces a newer sample
      if(inflight===probe)inflight=null;
      return v;
    });
    inflight=probe;
    return probe.p;
  };
}
export const getSystemIdleSecondsAsync=createIdleReader();

export function isAppRunningAsync(){
  if(process.platform!=='darwin')return Promise.resolve(false);
  return new Promise(res=>{
    execFile('pgrep',['-x','AIM'],{timeout:2000},(err)=>res(!err));
  });
}

function parseWindow(){
  const raw=String(process.env.AIM_UPDATE_WINDOW||'2-5');
  const m=/^(\d{1,2})-(\d{1,2})$/.exec(raw.trim());
  return m?[Number(m[1])%24,Number(m[2])%24]:[2,5];
}

function inHourWindow(hour,start,end){
  return start<=end?(hour>=start&&hour<end):(hour>=start||hour<end);
}

export function shouldAutoApply({
  pending,
  now=new Date(),
  appRunning=true,
  idleSeconds=null,
  busy=false,
  windowStart,
  windowEnd,
}={}){
  if(!pending)return {apply:false,reason:'none'};
  if(busy)return {apply:false,reason:'busy'};
  if(!appRunning)return {apply:true,reason:'app_closed',relaunch:false,background:true};
  const [ws,we]=windowStart!==undefined&&windowEnd!==undefined?[windowStart,windowEnd]:parseWindow();
  const hour=now.getHours();
  if(inHourWindow(hour,ws,we)&&typeof idleSeconds==='number'&&idleSeconds>=600){
    return {apply:true,reason:'overnight_idle',relaunch:true,background:true};
  }
  const ageMs=pending.staged_at?now.getTime()-pending.staged_at:0;
  if(ageMs>=24*3600e3&&typeof idleSeconds==='number'&&idleSeconds>=1800){
    return {apply:true,reason:'idle_fallback',relaunch:true,background:true};
  }
  return {apply:false,reason:'deferred_until_quit_or_night'};
}

export function getPendingUpdate(appDir,{currentVersion=VERSION}={}){
  const stagedRoot=path.join(appDir,'staged');
  const meta=readJsonSafe(path.join(stagedRoot,'pending.json'));
  if(!meta?.version)return null;
  const payloadDir=path.join(stagedRoot,String(meta.version));
  if(!existsSync(path.join(payloadDir,'aim2-home.mjs'))){rmSync(stagedRoot,{recursive:true,force:true});return null;}
  if(currentVersion!=='dev'&&meta.version<=currentVersion){rmSync(stagedRoot,{recursive:true,force:true});return null;}
  return {version:String(meta.version),note:String(meta.note||''),sha256:String(meta.sha256||''),staged_at:Number(meta.staged_at)||0};
}

export function installAppBundle(extractedDir,{targetPath,relaunch=process.env.AIM_NO_RELAUNCH!=='1',background=true,log=()=>{}}={}){
  const src=path.join(extractedDir,'AIM.app');
  if(!existsSync(src))return false;
  const homeDir=process.env.HOME||os.homedir();
  const candidates=targetPath?[targetPath]:[path.join(homeDir,'Applications','AIM.app'),'/Applications/AIM.app'];
  const dst=candidates.find(p=>existsSync(p)&&isWritableDir(path.dirname(p)));
  if(!dst)return false;
  const stage=`${dst}.new.${process.pid}`,backup=`${dst}.prev.${process.pid}`;
  try{
    rmSync(stage,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});
    execFileSync('ditto',[src,stage]);
    try{execFileSync('xattr',['-cr',stage],{stdio:'ignore'});}catch{}
    renameSync(dst,backup);
    try{renameSync(stage,dst);}catch(e){try{renameSync(backup,dst);}catch{}throw e;}
    rmSync(backup,{recursive:true,force:true});
    if(relaunch&&process.platform==='darwin'){
      let running=false;
      try{execFileSync('pgrep',['-x','AIM'],{stdio:'ignore'});running=true;}catch{}
      if(running){
        try{execFileSync('pkill',['-x','AIM'],{stdio:'ignore'});}catch{}
        try{execFileSync('/bin/sleep',['0.3'],{stdio:'ignore'});}catch{}
        try{execFileSync('open',background?['-g','-a',dst]:['-a',dst],{stdio:'ignore'});}catch{}
      }
    }
    log({outcome:'app_updated',path:dst});
    return true;
  }catch(e){
    rmSync(stage,{recursive:true,force:true});
    log({outcome:'app_update_error',error:String(e.message).slice(0,120)});
    return false;
  }
}

let applying=false;
export function applyStagedUpdate({appDir,log=()=>{},relaunch=true,background=true,exitAfter=true,targetPath,currentVersion=VERSION,reason='manual'}={}){
  if(applying)return {busy:true};
  const pending=getPendingUpdate(appDir,{currentVersion});
  if(!pending)return {none:true};
  const stagedRoot=path.join(appDir,'staged');
  const payloadDir=path.join(stagedRoot,pending.version);
  applying=true;
  try{
    execFileSync('ditto',[path.join(payloadDir,'aim2-home.mjs'),path.join(appDir,'aim2-home.mjs')]);
    if(existsSync(path.join(payloadDir,'ui')))execFileSync('ditto',[path.join(payloadDir,'ui'),path.join(appDir,'ui')]);
    if(process.platform==='darwin'&&process.env.AIM_SKIP_APP_UPDATE!=='1'){
      installAppBundle(payloadDir,{targetPath,relaunch,background,log});
    }
    writeFileSync(path.join(appDir,'version'),pending.version);
    rmSync(stagedRoot,{recursive:true,force:true});
    log({outcome:'updated',from:currentVersion,to:pending.version,reason});
    if(exitAfter)setTimeout(()=>process.exit(0),500);
    return {updated:pending.version,reason};
  }catch(e){
    log({outcome:'update_apply_error',version:pending.version,error:String(e.message).slice(0,120)});
    return {error:String(e.message).slice(0,120)};
  }finally{applying=false;}
}

export async function stageUpdate({relay,appDir,log=()=>{},ready=()=>true,fetchImpl=fetch,currentVersion=VERSION}={}){
  if(process.env.AIM_NO_UPDATE==='1')return {skipped:true};
  if(!ready())return {deferred:true}; // never download/swap mid-setup
  const m=await fetchImpl(relay+'/dl/manifest.json',{signal:AbortSignal.timeout(15000)}).then(r=>r.ok?r.json():null).catch(()=>null);
  if(!m||!m.version)return {none:true};
  if(!verifyManifest(m)){log({outcome:'update_bad_signature',version:m.version});return {bad:true};}
  const announcement=sanitizeAnnouncement(m.announcement);
  if(m.version<=currentVersion&&currentVersion!=='dev')return {current:true,version:currentVersion,announcement};
  if(currentVersion==='dev'&&!existsSync(path.join(appDir,'.auto-update')))return {dev:true,announcement};
  const already=getPendingUpdate(appDir,{currentVersion});
  if(already&&already.version===m.version&&already.sha256===m.sha256){
    return {staged:m.version,already:true,pending:already,announcement};
  }
  const res=await fetchImpl(relay+'/dl/aim2-mac.tgz',{signal:AbortSignal.timeout(120000)});
  if(!res.ok){log({outcome:'update_download_failed',version:m.version,status:res.status});return {bad:true,announcement};}
  const buf=Buffer.from(await res.arrayBuffer());
  if(createHash('sha256').update(buf).digest('hex')!==m.sha256){log({outcome:'update_bad_checksum',version:m.version});return {bad:true,announcement};}
  const t=await fsp.mkdtemp(path.join(os.tmpdir(),'aimu-')),f=path.join(t,'p.tgz');
  try{
    await fsp.writeFile(f,buf);
    const x=path.join(t,'x');await fsp.mkdir(x);
    await execFileAsync('tar',['-xzf',f,'-C',x]);
    const stagedRoot=path.join(appDir,'staged');
    const dstDir=path.join(stagedRoot,m.version);
    const tmpDir=path.join(stagedRoot,`.tmp.${m.version}.${process.pid}`);
    await fsp.mkdir(stagedRoot,{recursive:true});
    await fsp.rm(tmpDir,{recursive:true,force:true});
    await fsp.rm(dstDir,{recursive:true,force:true});
    await execFileAsync('ditto',[x,tmpDir]);
    await fsp.rename(tmpDir,dstDir);
    const pending={version:m.version,note:String(m.note||''),sha256:m.sha256,staged_at:Date.now()};
    const tmpMeta=path.join(stagedRoot,`pending.json.tmp.${process.pid}`);
    await fsp.writeFile(tmpMeta,JSON.stringify(pending,null,1),{mode:0o600});
    await fsp.rename(tmpMeta,path.join(stagedRoot,'pending.json'));
    log({outcome:'update_staged',from:currentVersion,to:m.version});
    return {staged:m.version,pending,announcement};
  }finally{await fsp.rm(t,{recursive:true,force:true}).catch(()=>{});}
}

export async function checkUpdate(opts){return stageUpdate(opts);}
