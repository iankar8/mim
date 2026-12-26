// Proactive metadata-only engine for MIM:
// - Quiet hours & away-idle notice coalescing
// - Quota reset watchdog & long-job completion triggers
// - Stuck-ask metadata flags (never toast-spamming)
// - Smart Spotlight Context Deck (0 LLM tokens, 0 message prose reading)
// - Blind-pipe agent-emitted suggestions & deferred idle task metadata
import {execFile} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,mkdirSync,renameSync,statSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomBytes} from 'node:crypto';
import {createIdleReader} from './update.mjs';

export const DISMISS_TTL_MS=4*3600e3;
export const AGENT_SUGGESTION_TTL_MS=4*3600e3;
export const STUCK_ASK_THRESHOLD_S=600;
export const LONG_JOB_THRESHOLD_MS=+(process.env.AIM_LONG_JOB_MS||25000);
export const AWAY_IDLE_THRESHOLD_S=+(process.env.AIM_AWAY_IDLE_S||120);
export const IDLE_QUEUE_THRESHOLD_S=+(process.env.AIM_IDLE_QUEUE_S||900);
export const IDLE_QUEUE_MAX_PER_SESSION=+(process.env.AIM_IDLE_QUEUE_MAX||3);
export const COLLISION_ACTIVE_WINDOW_MS=+(process.env.AIM_COLLISION_ACTIVE_MS||5*60e3);
export const COLLISION_MIM_SYNC_WINDOW_MS=+(process.env.AIM_COLLISION_SYNC_MS||15*60e3);
export const COLLISION_COOLDOWN_MS=+(process.env.AIM_COLLISION_COOLDOWN_MS||2*3600e3);
export const COUNCIL_DEFAULT_ORDER=['claude','codex','agy','opencode'];
const COLLISION_AGENTS=new Set(['codex','claude','agy']);

const AGENT_LABELS={
  codex:'Codex',
  claude:'Claude',
  opencode:'OpenCode',
  agy:'Antigravity',
  grok:'Grok Bot',
  muse:'Muse',
  duet:'Claude Duet',
  instinct:'Instinct',
};

export function agentLabel(name){
  const k=String(name||'').trim().toLowerCase().replace(/^@/,'');
  return AGENT_LABELS[k]||k||'Agent';
}

function writeAtomicJson(file,obj){
  mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=`${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp,JSON.stringify(obj,null,1),{mode:0o600});
  renameSync(tmp,file);
}

function readJsonSafe(file,fallback){
  if(!existsSync(file))return fallback;
  try{
    const parsed=JSON.parse(readFileSync(file,'utf8'));
    return parsed&&typeof parsed==='object'?parsed:fallback;
  }catch{
    return fallback;
  }
}

// --- Quiet hours (reuses wrap-around window logic like update.mjs's inHourWindow) ---
export function parseQuietHours(raw=process.env.AIM_QUIET_HOURS??'22:00-07:30'){
  const s=String(raw??'').trim().toLowerCase();
  if(!s||s==='off'||s==='none'||s==='0'||s==='false')return null;
  const m=/^(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?$/.exec(s);
  if(!m)return {startMin:22*60,endMin:7*60+30};
  const sh=Number(m[1])%24,sm=Number(m[2]||0)%60;
  const eh=Number(m[3])%24,em=Number(m[4]||0)%60;
  return {startMin:sh*60+sm,endMin:eh*60+em};
}

export function inMinuteWindow(minuteOfDay,startMin,endMin){
  if(startMin===endMin)return false;
  return startMin<endMin
    ?(minuteOfDay>=startMin&&minuteOfDay<endMin)
    :(minuteOfDay>=startMin||minuteOfDay<endMin);
}

export function inQuietHours(now=new Date(),rawWindow=process.env.AIM_QUIET_HOURS??'22:00-07:30'){
  const win=typeof rawWindow==='object'&&rawWindow!==null&&'startMin' in rawWindow
    ?rawWindow
    :parseQuietHours(rawWindow);
  if(!win)return false;
  const d=now instanceof Date?now:new Date(now);
  const mins=d.getHours()*60+d.getMinutes();
  return inMinuteWindow(mins,win.startMin,win.endMin);
}

// --- Action sanitizer for micro-toast 1-click buttons ---
const ALLOWED_ACTION_ENDPOINTS=new Set([
  '/api/session/open',
  '/api/retry',
  '/api/suggestions/exec',
  '/api/bind',
  '/api/send',
  '/api/task/create',
  '/api/proactive/sync-pair',
  '/api/exec-policy',
  '/api/agent/signin',
]);

export function sanitizeNoticeAction(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const label=typeof raw.label==='string'?raw.label.trim().slice(0,32):'';
  const endpoint=typeof raw.endpoint==='string'?raw.endpoint.trim():'';
  if(!label||!ALLOWED_ACTION_ENDPOINTS.has(endpoint))return null;
  const payload=raw.payload&&typeof raw.payload==='object'&&!Array.isArray(raw.payload)?raw.payload:{};
  return {label,endpoint,payload};
}

// --- Away-idle & quiet-hours notice coalescing gate ---
export function createNoticeGate({
  emitNotice,
  getIdleSeconds=createIdleReader({ttlMs:2000}),
  now=()=>new Date(),
  quietHours=process.env.AIM_QUIET_HOURS??'22:00-07:30',
  awayThresholdS=AWAY_IDLE_THRESHOLD_S,
}={}){
  const queued=[];
  const seenIds=new Set();

  function enqueue(item){
    if(seenIds.has(item.id))return;
    seenIds.add(item.id);
    queued.push(item);
    if(queued.length>30){
      const dropped=queued.shift();
      if(dropped)seenIds.delete(dropped.id);
    }
  }

  function buildCoalescedSummary(items,ts){
    if(items.length===1)return items[0];
    const titles=[];
    for(const it of items){
      const t=String(it.title||'').trim();
      if(t&&!titles.includes(t))titles.push(t);
    }
    const preview=titles.slice(0,3).join(', ')+(titles.length>3?` +${titles.length-3} more`:'');
    const lastWithAction=[...items].reverse().find(it=>it.action);
    return {
      id:`away_${ts}_${items.length}`,
      title:`While you were away (${items.length})`,
      body:preview||`${items.length} updates`,
      action:lastWithAction?.action||null,
    };
  }

  async function flushIfReady(){
    if(!queued.length)return {flushed:0};
    const cur=now();
    if(inQuietHours(cur,quietHours))return {flushed:0,reason:'quiet_hours'};
    let idle=null;
    try{idle=await getIdleSeconds();}catch{idle=null;}
    // Another notice or tick may have flushed this queue while we waited.
    if(!queued.length)return {flushed:0};
    if(typeof idle==='number'&&idle>awayThresholdS)return {flushed:0,reason:'still_away'};
    const batch=queued.splice(0,queued.length);
    seenIds.clear();
    const summary=buildCoalescedSummary(batch,cur.getTime());
    emitNotice(summary.id,summary.title,summary.body,summary.action||undefined);
    return {flushed:batch.length,emitted:summary};
  }

  async function notify(id,title,body,action=null,opts={}){
    const cleanAction=sanitizeNoticeAction(action);
    const cur=now();
    if(opts?.urgent){
      emitNotice(id,title,body,cleanAction||undefined);
      return {status:'emitted',urgent:true};
    }
    if(inQuietHours(cur,quietHours)){
      enqueue({id,title,body,action:cleanAction,at:cur.getTime()});
      return {status:'queued',reason:'quiet_hours'};
    }
    let idle=null;
    try{idle=await getIdleSeconds();}catch{idle=null;}
    if(typeof idle==='number'&&idle>awayThresholdS){
      enqueue({id,title,body,action:cleanAction,at:cur.getTime()});
      return {status:'queued',reason:'away'};
    }
    // User is active & outside quiet hours: flush any prior away queue first.
    if(queued.length){
      await flushIfReady();
    }
    emitNotice(id,title,body,cleanAction||undefined);
    return {status:'emitted'};
  }

  return {
    notify,
    tick:flushIfReady,
    queuedCount:()=>queued.length,
    getQueued:()=>queued.slice(),
  };
}

// --- Persistent proactive state (dismissed suggestions, agent-pushed suggestions, quota epochs, collision cooldowns) ---
export function loadProactiveState(dir,nowMs=Date.now()){
  const file=path.join(dir,'proactive-state.json');
  const raw=readJsonSafe(file,{});
  const dismissed={};
  for(const [id,at] of Object.entries(raw.dismissed||{})){
    if(typeof at==='number'&&nowMs-at<DISMISS_TTL_MS)dismissed[id]=at;
  }
  const agentSuggestions=(Array.isArray(raw.agent_suggestions)?raw.agent_suggestions:[])
    .filter(s=>s&&typeof s==='object'&&typeof s.id==='string'&&typeof s.at==='number'&&nowMs-s.at<AGENT_SUGGESTION_TTL_MS)
    .slice(0,20);
  const quotaNotified=raw.quota_notified&&typeof raw.quota_notified==='object'?{...raw.quota_notified}:{};
  const collisionNotified={};
  for(const [wd,at] of Object.entries(raw.collision_notified||{})){
    if(typeof at==='number'&&nowMs-at<COLLISION_COOLDOWN_MS)collisionNotified[wd]=at;
  }
  const collisionSynced={};
  for(const [wd,at] of Object.entries(raw.collision_synced||{})){
    if(typeof at==='number'&&nowMs-at<COLLISION_COOLDOWN_MS)collisionSynced[wd]=at;
  }
  return {
    dismissed,
    agent_suggestions:agentSuggestions,
    quota_notified:quotaNotified,
    collision_notified:collisionNotified,
    collision_synced:collisionSynced,
  };
}

export function saveProactiveState(dir,state,nowMs=Date.now()){
  const dismissed={};
  for(const [id,at] of Object.entries(state.dismissed||{})){
    if(typeof at==='number'&&nowMs-at<DISMISS_TTL_MS)dismissed[id]=at;
  }
  const agentSuggestions=(Array.isArray(state.agent_suggestions)?state.agent_suggestions:[])
    .filter(s=>s&&typeof s==='object'&&typeof s.id==='string'&&typeof s.at==='number'&&nowMs-s.at<AGENT_SUGGESTION_TTL_MS)
    .slice(0,20);
  const collisionNotified={};
  for(const [wd,at] of Object.entries(state.collision_notified||{})){
    if(typeof at==='number'&&nowMs-at<COLLISION_COOLDOWN_MS)collisionNotified[wd]=at;
  }
  const collisionSynced={};
  for(const [wd,at] of Object.entries(state.collision_synced||{})){
    if(typeof at==='number'&&nowMs-at<COLLISION_COOLDOWN_MS)collisionSynced[wd]=at;
  }
  const clean={
    dismissed,
    agent_suggestions:agentSuggestions,
    quota_notified:state.quota_notified&&typeof state.quota_notified==='object'?state.quota_notified:{},
    collision_notified:collisionNotified,
    collision_synced:collisionSynced,
  };
  writeAtomicJson(path.join(dir,'proactive-state.json'),clean);
  return clean;
}

export function markCollisionNotified(dir,workdir,nowMs=Date.now()){
  const wd=typeof workdir==='string'&&workdir.trim()?path.resolve(workdir.trim()):'';
  if(!wd)return null;
  const st=loadProactiveState(dir,nowMs);
  st.collision_notified[wd]=nowMs;
  saveProactiveState(dir,st,nowMs);
  return st;
}

export function markCollisionSynced(dir,workdir,nowMs=Date.now()){
  const wd=typeof workdir==='string'&&workdir.trim()?path.resolve(workdir.trim()):'';
  if(!wd)return null;
  const st=loadProactiveState(dir,nowMs);
  st.collision_notified[wd]=nowMs;
  st.collision_synced[wd]=nowMs;
  saveProactiveState(dir,st,nowMs);
  return st;
}

export function dismissSuggestionInDir(dir,id,nowMs=Date.now()){
  const cleanId=String(id||'').trim().slice(0,120);
  if(!cleanId)return null;
  const st=loadProactiveState(dir,nowMs);
  st.dismissed[cleanId]=nowMs;
  st.agent_suggestions=st.agent_suggestions.filter(s=>s.id!==cleanId);
  saveProactiveState(dir,st,nowMs);
  return st;
}

// --- Explicit agent-emitted structured suggestion validation (Blind-Pipe Hook) ---
const VALID_SUGGESTION_KINDS=new Set(['send','task','task_idle']);

export function sanitizeAgentSuggestion(raw,nowMs=Date.now()){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const kind=String(raw.kind||'').trim().toLowerCase();
  if(!VALID_SUGGESTION_KINDS.has(kind))return null;
  const label=String(raw.label||'').replace(/\s+/g,' ').trim().slice(0,90);
  if(!label)return null;
  const to=String(raw.to||'').trim().replace(/^@/,'').toLowerCase();
  if(!/^[a-z0-9_/-]{2,40}$/.test(to))return null;
  const from=String(raw.from||'agent').trim().replace(/^@/,'').toLowerCase().slice(0,30)||'agent';
  const subtitle=raw.subtitle?String(raw.subtitle).replace(/\s+/g,' ').trim().slice(0,120):undefined;
  const title=raw.title?String(raw.title).replace(/\s+/g,' ').trim().slice(0,200):undefined;
  const text=raw.text?String(raw.text).slice(0,4000):undefined;
  if(kind==='send'&&!text&&!title)return null;
  if((kind==='task'||kind==='task_idle')&&!title&&!label)return null;
  const id=typeof raw.id==='string'&&/^[a-zA-Z0-9_-]{4,80}$/.test(raw.id.trim())
    ?raw.id.trim()
    :`ag_${from}_${randomBytes(5).toString('hex')}`;
  return {
    id,
    from,
    kind,
    to,
    label,
    subtitle,
    title:title||label,
    text:text||title||label,
    at:typeof raw.at==='number'?raw.at:nowMs,
  };
}

export function pushAgentSuggestion(dir,raw,nowMs=Date.now()){
  const sug=sanitizeAgentSuggestion(raw,nowMs);
  if(!sug)return null;
  const st=loadProactiveState(dir,nowMs);
  delete st.dismissed[sug.id];
  st.agent_suggestions=[sug,...st.agent_suggestions.filter(x=>x.id!==sug.id)].slice(0,20);
  saveProactiveState(dir,st,nowMs);
  return sug;
}

// --- Deferred task metadata (DIR/task-meta.json) ---
export function loadTaskMeta(dir){
  return readJsonSafe(path.join(dir,'task-meta.json'),{});
}

export function saveTaskMeta(dir,meta){
  writeAtomicJson(path.join(dir,'task-meta.json'),meta||{});
  return meta||{};
}

export function setTaskMeta(dir,taskId,patch={}){
  if(!taskId)return null;
  const all=loadTaskMeta(dir);
  const next={...(all[taskId]||{}),...patch,updated_at:Date.now()};
  all[taskId]=next;
  saveTaskMeta(dir,all);
  return next;
}

export function clearTaskDefer(dir,taskId,nowMs=Date.now()){
  if(!taskId)return null;
  const all=loadTaskMeta(dir);
  const prev=all[taskId]||null;
  const next={...(prev||{}),dispatched:true,dispatched_at:nowMs,updated_at:nowMs};
  delete next.defer;
  all[taskId]=next;
  saveTaskMeta(dir,all);
  return {previous:prev,entry:next};
}

export function isOnAcPowerAsync(){
  if(process.platform!=='darwin')return Promise.resolve(false);
  return new Promise(res=>{
    execFile('/usr/bin/pmset',['-g','batt'],{encoding:'utf8',timeout:2500},(err,out)=>{
      if(err)return res(false);
      res(/AC Power/i.test(String(out||'')));
    });
  });
}

export function shouldRunIdleQueue({
  idleSeconds=null,
  onAcPower=false,
  runsThisSession=0,
  maxPerSession=IDLE_QUEUE_MAX_PER_SESSION,
  busy=false,
  idleThresholdS=IDLE_QUEUE_THRESHOLD_S,
}={}){
  if(busy)return {run:false,reason:'busy'};
  if(runsThisSession>=maxPerSession)return {run:false,reason:'session_limit'};
  if(!onAcPower)return {run:false,reason:'on_battery'};
  if(typeof idleSeconds!=='number'||idleSeconds<idleThresholdS)return {run:false,reason:'not_idle'};
  return {run:true,reason:'idle_ac_ready'};
}

// --- Stuck-ask metadata detector (ZERO prose access) ---
export function findStuckAsks(asksInput,nowMs=Date.now(),thresholdS=STUCK_ASK_THRESHOLD_S){
  const list=Array.isArray(asksInput)?asksInput:Object.values(asksInput||{});
  const out=[];
  for(const a of list){
    if(!a||typeof a!=='object')continue;
    if(a.state!=='open'||a.kind==='note')continue;
    if(typeof a.at!=='number')continue;
    const ageMs=nowMs-a.at;
    if(ageMs<=thresholdS*1000)continue;
    out.push({
      id:String(a.id||''),
      to:String(a.to||''),
      from:String(a.from||''),
      external:!!a.external,
      age_s:Math.round(ageMs/1000),
      at:a.at,
    });
  }
  out.sort((x,y)=>y.age_s-x.age_s);
  return out;
}

// --- Quota reset watchdog (tracks out_of_usage cooldown epochs, fires 1 notice on expiry) ---
export function createQuotaWatchdog({dir,now=()=>Date.now()}={}){
  const tracked=new Map(); // agent -> { until }

  function observe(cooldowns){
    if(!cooldowns)return;
    const entries=cooldowns instanceof Map?cooldowns.entries():Object.entries(cooldowns);
    for(const [agent,cd] of entries){
      if(cd&&cd.code==='out_of_usage'&&typeof cd.until==='number'&&cd.until>0){
        tracked.set(agent,{until:cd.until});
      }
    }
  }

  function checkExpired({cooldowns,failedJobs,onClearCooldown}={}){
    observe(cooldowns);
    const nowMs=now();
    const state=dir?loadProactiveState(dir,nowMs):{dismissed:{},agent_suggestions:[],quota_notified:{}};
    const events=[];
    let stateDirty=false;

    for(const [agent,rec] of [...tracked.entries()]){
      if(rec.until>nowMs)continue;
      const alreadyEpoch=state.quota_notified?.[agent];
      tracked.delete(agent);
      if(cooldowns instanceof Map){
        const cur=cooldowns.get(agent);
        if(cur&&cur.code==='out_of_usage'&&cur.until<=nowMs){
          cooldowns.delete(agent);
          onClearCooldown?.(agent);
        }
      }
      if(alreadyEpoch===rec.until)continue;
      state.quota_notified[agent]=rec.until;
      stateDirty=true;

      // Find any failed job for this agent (metadata only: job id + target agent)
      let failedId=null;
      if(failedJobs){
        const fEntries=failedJobs instanceof Map?failedJobs.entries():Object.entries(failedJobs);
        for(const [fid,fj] of fEntries){
          const target=fj?.kind==='incoming'?fj?.m?.to?.agent:fj?.job?.to_agent;
          if(target===agent){failedId=fid;break;}
        }
      }

      events.push({
        id:`quota_reset_${agent}_${rec.until}`,
        agent,
        until:rec.until,
        title:`${agentLabel(agent)} quota reset`,
        body:failedId?'Ready to retry your waiting job.':'Available for messages again.',
        action:failedId?{label:'Retry',endpoint:'/api/retry',payload:{id:failedId}}:null,
      });
    }

    if(stateDirty&&dir)saveProactiveState(dir,state,nowMs);
    return events;
  }

  return {observe,checkExpired,trackedCount:()=>tracked.size};
}

// --- Cached git dirty repo scanner (1.5s timeout, 30s cache, counts lines ONLY — zero diff prose) ---
export function createGitDirtyScanner({
  ttlMs=30000,
  timeoutMs=1500,
  execGit=null,
  homeDir=process.env.HOME||os.homedir(),
}={}){
  const cache=new Map(); // workdir -> { at, dirtyCount }
  const normHome=path.resolve(homeDir||'/');

  const runGitStatus=execGit||((workdir)=>new Promise(res=>{
    execFile('git',['-C',workdir,'status','--porcelain'],{encoding:'utf8',timeout:timeoutMs,maxBuffer:256*1024},(err,out)=>{
      if(err)return res(null);
      const lines=String(out||'').split('\n').filter(l=>l.trim().length>0);
      res(lines.length);
    });
  }));

  async function scan(recentSessions=[],nowMs=Date.now()){
    const seen=new Set();
    const results=[];
    for(const sess of recentSessions){
      const rawWd=sess?.workdir;
      if(!rawWd||typeof rawWd!=='string')continue;
      const wd=path.resolve(rawWd);
      if(seen.has(wd)||wd===normHome||wd==='/')continue;
      if(!existsSync(wd))continue;
      try{if(!statSync(wd).isDirectory())continue;}catch{continue;}
      seen.add(wd);

      let dirtyCount=null;
      const hit=cache.get(wd);
      if(hit&&nowMs-hit.at<ttlMs){
        dirtyCount=hit.dirtyCount;
      }else{
        dirtyCount=await runGitStatus(wd);
        cache.set(wd,{at:nowMs,dirtyCount});
      }
      if(typeof dirtyCount==='number'&&dirtyCount>=2){
        results.push({
          workdir:wd,
          repoName:path.basename(wd),
          dirtyCount,
          sourceAgent:sess.agent,
          updated_at:sess.updated_at||0,
        });
      }
    }
    return results;
  }

  return {scan,clearCache:()=>cache.clear()};
}

function pickPeerAgent(sourceAgent,localAgents=[],statusAgents={},cooldowns=null,nowMs=Date.now()){
  const src=String(sourceAgent||'').toLowerCase();
  const preferred=src==='claude'?['codex','agy','opencode']
    :src==='codex'?['claude','agy','opencode']
    :['codex','claude','agy','opencode'];
  const avail=localAgents.filter(a=>a!==src);
  const isHealthy=a=>{
    if(statusAgents?.[a]?.state==='down')return false;
    const cd=cooldowns instanceof Map?cooldowns.get(a):cooldowns?.[a];
    if(cd&&cd.until>nowMs)return false;
    return true;
  };
  for(const cand of preferred){
    if(avail.includes(cand)&&isHealthy(cand))return cand;
  }
  return avail.find(isHealthy)||preferred.find(c=>avail.includes(c))||null;
}

function formatShortAge(ms){
  const s=Math.max(1,Math.round(ms/1000));
  if(s<60)return `${s}s ago`;
  if(s<3600)return `${Math.round(s/60)}m ago`;
  return `${Math.round(s/3600)}h ago`;
}

// --- /council agent selection (skips agents in cooldown or down; falls back to any 2 local agents) ---
export function selectCouncilAgents({
  localAgents=[],
  statusAgents={},
  cooldowns=null,
  requestedAgents=null,
  now=Date.now(),
}={}){
  const nowMs=typeof now==='number'?now:now.getTime();
  const clean=a=>String(a||'').trim().replace(/^@/,'').toLowerCase();
  const avail=[];
  const seenAvail=new Set();
  for(const raw of (Array.isArray(localAgents)?localAgents:[])){
    const a=clean(raw);
    if(!a||a==='me'||a==='probe'||seenAvail.has(a))continue;
    seenAvail.add(a);
    avail.push(a);
  }
  const orderedPool=[
    ...COUNCIL_DEFAULT_ORDER.filter(a=>seenAvail.has(a)),
    ...avail.filter(a=>!COUNCIL_DEFAULT_ORDER.includes(a)),
  ];
  const isHealthy=a=>{
    if(statusAgents?.[a]?.state==='down')return false;
    const cd=cooldowns instanceof Map?cooldowns.get(a):cooldowns?.[a];
    if(cd&&typeof cd.until==='number'&&cd.until>nowMs)return false;
    return true;
  };
  const chosen=[];
  const addChosen=a=>{
    if(!a||!seenAvail.has(a)||chosen.includes(a)||chosen.length>=2)return;
    chosen.push(a);
  };
  if(Array.isArray(requestedAgents)&&requestedAgents.length){
    for(const r of requestedAgents)addChosen(clean(r));
  }
  for(const a of orderedPool){
    if(chosen.length>=2)break;
    if(isHealthy(a))addChosen(a);
  }
  if(chosen.length<2){
    for(const a of orderedPool){
      if(chosen.length>=2)break;
      addChosen(a);
    }
  }
  const remaining=orderedPool.filter(a=>!chosen.includes(a));
  const tiebreaker=remaining.find(isHealthy)||remaining[0]||null;
  return {agents:chosen,tiebreaker};
}

// --- Live Multi-Agent Collision Radar (0-token, strictly metadata-only: workdir + mtime + timestamps) ---
function extractAgentId(party){
  const raw=String(party||'').trim().replace(/^@/,'').toLowerCase();
  if(!raw)return '';
  const idx=raw.lastIndexOf('/');
  return idx>=0?raw.slice(idx+1):raw;
}

export function detectRepoCollisions({
  sessionsByAgent={},
  recentThreads=[],
  dismissedCollisions={},
  now=Date.now(),
  homeDir=process.env.HOME||os.homedir(),
  activeWindowMs=COLLISION_ACTIVE_WINDOW_MS,
  syncWindowMs=COLLISION_MIM_SYNC_WINDOW_MS,
  cooldownMs=COLLISION_COOLDOWN_MS,
}={}){
  const nowMs=typeof now==='number'?now:now.getTime();
  const normHome=path.resolve(homeDir||'/');

  // Collect normalized workdir -> Map<agent, latestUpdatedAtMs>
  const byWorkdir=new Map();
  const recordSession=(agentRaw,sess)=>{
    const agent=String(agentRaw||'').trim().toLowerCase();
    if(!COLLISION_AGENTS.has(agent))return;
    const rawWd=sess?.workdir;
    if(!rawWd||typeof rawWd!=='string'||!rawWd.trim())return;
    const updatedAt=sess?.updated_at;
    if(typeof updatedAt!=='number'||!Number.isFinite(updatedAt))return;
    if(nowMs-updatedAt>activeWindowMs||updatedAt-nowMs>60e3)return;
    const wd=path.resolve(rawWd.trim());
    if(wd==='/'||wd===normHome)return;
    let map=byWorkdir.get(wd);
    if(!map){map=new Map();byWorkdir.set(wd,map);}
    const prev=map.get(agent)||0;
    if(updatedAt>prev)map.set(agent,updatedAt);
  };

  if(Array.isArray(sessionsByAgent)){
    for(const sess of sessionsByAgent)recordSession(sess?.agent,sess);
  }else if(sessionsByAgent&&typeof sessionsByAgent==='object'){
    for(const [agent,list] of Object.entries(sessionsByAgent)){
      if(!Array.isArray(list))continue;
      for(const sess of list)recordSession(agent,sess);
    }
  }

  // Index recent agent-to-agent MIM message timestamps ONLY (zero prose fields read!)
  const recentPairs=new Set();
  for(const m of (Array.isArray(recentThreads)?recentThreads:[])){
    if(!m||typeof m!=='object')continue;
    const at=m.at;
    if(typeof at!=='number'||nowMs-at>syncWindowMs)continue;
    const fromA=extractAgentId(m.from);
    const toA=extractAgentId(m.to);
    if(!fromA||!toA||fromA===toA)continue;
    if(!COLLISION_AGENTS.has(fromA)||!COLLISION_AGENTS.has(toA))continue;
    recentPairs.add([fromA,toA].sort().join('~'));
  }

  const isCoolingRepo=wd=>{
    if(!dismissedCollisions||typeof dismissedCollisions!=='object')return false;
    const at=dismissedCollisions[wd];
    return typeof at==='number'&&nowMs-at<cooldownMs;
  };

  const collisions=[];
  for(const [workdir,agentMap] of byWorkdir.entries()){
    if(agentMap.size<2)continue;
    if(isCoolingRepo(workdir))continue;
    // Rank active agents by most recent activity, pick top 2 distinct local agents
    const ranked=[...agentMap.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
    const pair=ranked.slice(0,2).map(([a])=>a).sort();
    const pairKey=pair.join('~');
    if(recentPairs.has(pairKey))continue;
    const repoName=path.basename(workdir);
    const lastActiveAt=Math.max(agentMap.get(pair[0])||0,agentMap.get(pair[1])||0);
    collisions.push({
      id:`collision_${repoName}_${pair.join('_')}`,
      workdir,
      repoName,
      agents:pair,
      last_active_at:lastActiveAt,
      title:`${agentLabel(pair[0])} & ${agentLabel(pair[1])} both in ${repoName}`,
      body:"Active in the same folder · sync so they don't overwrite each other.",
      action:{
        label:'Sync context',
        endpoint:'/api/proactive/sync-pair',
        payload:{agents:pair,workdir},
      },
    });
  }
  collisions.sort((a,b)=>b.last_active_at-a.last_active_at||a.repoName.localeCompare(b.repoName));
  return collisions;
}

// --- Smart Spotlight Context Deck (100% metadata-only, 0 LLM tokens, top 3 ranked) ---
export function computeSuggestions({
  status={},
  asks=[],
  cooldowns=new Map(),
  failedJobs=new Map(),
  tasks=[],
  agentSuggestions=[],
  dismissed={},
  recentSessions=[],
  dirtyRepos=[],
  collisions=[],
  threadStats=null,
  localAgents=null,
  now=Date.now(),
  limit=3,
}={}){
  const nowMs=typeof now==='number'?now:now.getTime();
  const isDismissed=id=>{
    const at=dismissed?.[id];
    return typeof at==='number'&&nowMs-at<DISMISS_TTL_MS;
  };
  const isCoolingDown=agent=>{
    const cd=cooldowns instanceof Map?cooldowns.get(agent):cooldowns?.[agent];
    return !!(cd&&typeof cd.until==='number'&&cd.until>nowMs);
  };

  const candidates=[];
  const seenIds=new Set();
  const push=s=>{
    if(!s||!s.id||seenIds.has(s.id)||isDismissed(s.id))return;
    seenIds.add(s.id);
    candidates.push(s);
  };

  // 1. Explicit agent-emitted suggestions (highest priority when fresh < 4h)
  const freshAgentSugs=(Array.isArray(agentSuggestions)?agentSuggestions:[])
    .filter(s=>s&&typeof s.id==='string'&&typeof s.at==='number'&&nowMs-s.at<AGENT_SUGGESTION_TTL_MS)
    .sort((a,b)=>b.at-a.at);
  for(const s of freshAgentSugs){
    const sub=s.subtitle||(
      s.kind==='task_idle'?`Queue for idle · @${s.to}`:
      s.kind==='task'?`Create task · @${s.to}`:
      `Send to @${s.to}`
    );
    push({
      id:s.id,
      kind:s.kind,
      priority:100,
      source:'agent',
      agent:s.from,
      badge:agentLabel(s.from),
      title:s.label,
      subtitle:sub,
      action:{
        type:s.kind,
        to:s.to,
        title:s.title||s.label,
        text:s.text||s.title||s.label,
        defer:s.kind==='task_idle'?'idle':undefined,
      },
    });
  }

  // 1b. Live multi-agent collision radar (high priority metadata-only)
  for(const col of (Array.isArray(collisions)?collisions:[])){
    if(!col||!col.workdir||!Array.isArray(col.agents)||col.agents.length<2)continue;
    const repoName=col.repoName||path.basename(col.workdir);
    const id=col.id||`collision_${repoName}_${col.agents.join('_')}`;
    push({
      id,
      kind:'sync_pair',
      priority:95,
      source:'metadata',
      agent:col.agents[0],
      badge:'Collision',
      title:col.title||`${agentLabel(col.agents[0])} & ${agentLabel(col.agents[1])} both in ${repoName}`,
      subtitle:col.body||"Active in the same folder · sync so they don't overwrite each other.",
      action:{
        type:'sync_pair',
        agents:col.agents.slice(0,2),
        workdir:col.workdir,
      },
    });
  }

  // 2. Failed / cooldown-cleared job retry
  const fEntries=failedJobs instanceof Map?failedJobs.entries():Object.entries(failedJobs||{});
  for(const [fid,fj] of fEntries){
    const target=fj?.kind==='incoming'?fj?.m?.to?.agent:fj?.job?.to_agent;
    if(!target||isCoolingDown(target))continue;
    if(status?.agents?.[target]?.state==='down')continue;
    push({
      id:`retry_${fid}`,
      kind:'retry',
      priority:90,
      source:'metadata',
      agent:target,
      title:`Retry ${agentLabel(target)}`,
      subtitle:'Failed job ready to retry now',
      action:{type:'retry',id:fid},
    });
  }

  // 3. Uncommitted dirty git repo peer review
  const locals=Array.isArray(localAgents)?localAgents:Object.keys(status?.agents||{});
  const sortedDirty=(Array.isArray(dirtyRepos)?dirtyRepos:[])
    .filter(r=>r&&r.workdir&&r.repoName&&r.dirtyCount>=2)
    .sort((a,b)=>(b.updated_at||0)-(a.updated_at||0));
  for(const repo of sortedDirty){
    const peer=pickPeerAgent(repo.sourceAgent,locals,status?.agents,cooldowns,nowMs);
    if(!peer)continue;
    push({
      id:`dirty_${repo.repoName}_${peer}`,
      kind:'send',
      priority:75,
      source:'metadata',
      agent:peer,
      title:`Ask ${agentLabel(peer)} to review ${repo.repoName}`,
      subtitle:`${repo.dirtyCount} uncommitted changes`,
      action:{
        type:'send',
        to:`@${peer}`,
        text:`Review my uncommitted changes in ${repo.workdir} (${repo.repoName}) and flag any bugs, edge cases, or regressions.`,
      },
    });
    break; // At most 1 dirty-repo suggestion in the deck
  }

  // 4. Open ask waiting >10m (strictly metadata: id, to, age_s — zero prose)
  const stuck=findStuckAsks(asks,nowMs,STUCK_ASK_THRESHOLD_S);
  if(stuck.length){
    const top=stuck[0];
    const mins=Math.max(10,Math.round(top.age_s/60));
    const targetClean=top.to.replace(/^@/,'');
    push({
      id:`ask_${top.id}`,
      kind:top.external?'open_main':'nudge',
      priority:65,
      source:'metadata',
      agent:targetClean,
      title:top.external?`Check open ask to ${top.to}`:`Nudge ${agentLabel(targetClean)} on open ask`,
      subtitle:`Waiting ${mins}m with no reply`,
      action:top.external
        ?{type:'open_main'}
        :{type:'nudge',ask_id:top.id,to:`@${targetClean}`},
    });
  }

  // 5. Bloated Codex pinned thread
  const codexStats=threadStats?.codex||status?.thread_stats?.codex;
  if(codexStats?.large){
    const mb=typeof codexStats.bytes==='number'?(codexStats.bytes/1048576).toFixed(1):null;
    push({
      id:'rotate_codex',
      kind:'rotate_codex',
      priority:55,
      source:'metadata',
      agent:'codex',
      title:'Start fresh Codex thread',
      subtitle:mb?`Pinned thread is ${mb} MB`:'Pinned thread is large',
      action:{type:'rotate_codex'},
    });
  }

  // 6. Most recent active local session
  const freshSessions=(Array.isArray(recentSessions)?recentSessions:[])
    .filter(s=>s&&s.id&&s.agent&&typeof s.updated_at==='number'&&nowMs-s.updated_at<24*3600e3)
    .sort((a,b)=>b.updated_at-a.updated_at);
  if(freshSessions.length){
    const top=freshSessions[0];
    const agLabel=agentLabel(top.agent);
    const repoLabel=top.workdir?path.basename(top.workdir):(top.label||'session');
    const title=repoLabel.toLowerCase()===agLabel.toLowerCase()
      ?`Resume recent ${agLabel} session`
      :`Resume ${repoLabel} in ${agLabel}`;
    push({
      id:`resume_${top.agent}_${String(top.id).slice(0,8)}`,
      kind:'open_session',
      priority:40,
      source:'metadata',
      agent:top.agent,
      title,
      subtitle:`Open Terminal · ${formatShortAge(nowMs-top.updated_at)}`,
      action:{
        type:'open_session',
        agent:top.agent,
        session_id:top.id,
        workdir:top.workdir||undefined,
      },
    });
  }

  // Note: `tasks` parameter is accepted for future metadata scoring (e.g. idle-deferred count) without ever touching prose.
  void tasks;

  candidates.sort((a,b)=>b.priority-a.priority);
  return candidates.slice(0,limit);
}
