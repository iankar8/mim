// Local full-text thread store (~/.aim2/threads.jsonl) with monotonic iMessage-style delivery states and unread tracking.
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync} from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

const RANK={sending:0,sent:1,delivered:2,thinking:3,replied:4};

function parseParty(p,ownHandle){
  const clean=String(p||'').replace(/^@/,'');
  if(clean.includes('/')){const [h,a]=clean.split('/');return {handle:h,agent:a};}
  return {handle:ownHandle,agent:clean};
}

export function threadKeyFor(from,to,ownHandle){
  const f=parseParty(from,ownHandle),t=parseParty(to,ownHandle);
  if(f.handle&&f.handle!==ownHandle)return '@'+f.handle;
  if(t.handle&&t.handle!==ownHandle)return '@'+t.handle;
  if(f.agent==='me'&&t.agent&&t.agent!=='me')return t.agent;
  if(t.agent==='me'&&f.agent&&f.agent!=='me')return f.agent;
  return t.agent||f.agent||'all';
}

export function createThreads({dir,handle,onChange=()=>{}}){
  mkdirSync(dir,{recursive:true,mode:0o700});
  const LOG=path.join(dir,'threads.jsonl'),READS=path.join(dir,'thread-reads.json');
  const writeAtomic=(file,data)=>{const tmp=`${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;writeFileSync(tmp,data,{mode:0o600});renameSync(tmp,file);};
  const byId=new Map();
  let order=[];
  let lineCount=0;
  let reads={};
  try{if(existsSync(READS))reads=JSON.parse(readFileSync(READS,'utf8'))||{};}catch{}

  function applyRecord(rec){
    if(!rec||!rec.id)return;
    if(rec._op==='patch'){
      const cur=byId.get(rec.id);
      if(!cur)return;
      mergePatch(cur,rec.patch,true);
      return;
    }
    if(byId.has(rec.id)){
      Object.assign(byId.get(rec.id),rec);
    }else{
      byId.set(rec.id,rec);
      order.push(rec.id);
    }
  }

  function mergePatch(cur,patch,force=false){
    if(!patch)return false;
    let changed=false;
    if(patch.status&&patch.status!==cur.status){
      const nextR=RANK[patch.status],curR=RANK[cur.status];
      const allow=force||patch.force||patch.status==='failed'||patch.status==='held'||cur.status==='held'||cur.status==='failed'||(nextR!==undefined&&(curR===undefined||nextR>curR));
      if(allow){cur.status=patch.status;cur.status_at=patch.status_at||Date.now();changed=true;}
    }
    for(const k of ['status_note','latency_ms','mode','retry_count','text','error_code','error_action','error_details','batch_id','batch_label','reactions','session_id','workdir','file_path']){
      if(patch[k]!==undefined&&cur[k]!==patch[k]){cur[k]=patch[k];changed=true;}
    }
    return changed;
  }

  if(existsSync(LOG)){
    const raw=readFileSync(LOG,'utf8').split('\n').filter(Boolean);
    lineCount=raw.length;
    for(const l of raw){try{applyRecord(JSON.parse(l));}catch{}}
  }

  function compactIfNeeded(){
    if(lineCount<2500)return;
    const keep=order.slice(-2000);
    const lines=keep.map(id=>JSON.stringify(byId.get(id))).filter(Boolean);
    writeAtomic(LOG,lines.join('\n')+(lines.length?'\n':''));
    const keepSet=new Set(keep);
    for(const id of [...byId.keys()])if(!keepSet.has(id))byId.delete(id);
    order=keep;
    lineCount=lines.length;
  }

  function appendLine(obj){
    writeFileSync(LOG,JSON.stringify(obj)+'\n',{flag:'a',mode:0o600});
    lineCount++;
    compactIfNeeded();
  }

  function seedFromAsks(asksObj){
    if(order.length>0||!asksObj)return;
    const list=Object.values(asksObj).sort((a,b)=>(a.at||0)-(b.at||0)).slice(-80);
    const touched=new Set();
    for(const a of list){
      const from=a.from?.includes('/')?(a.from.startsWith('@')?a.from:'@'+a.from):`@${handle}/${a.from}`;
      const to=a.to?.includes('/')?(a.to.startsWith('@')?a.to:'@'+a.to):`@${handle}/${a.to}`;
      const thread=threadKeyFor(from,to,handle);
      touched.add(thread);
      const status=a.state==='resolved'?'replied':a.state==='note'?'sent':'thinking';
      const rec={id:a.id,thread,from,to,text:String(a.text||''),at:a.at||Date.now(),status,external:!!a.external};
      applyRecord(rec);appendLine(rec);
      if(a.state==='resolved'&&a.reply){
        const rid=a.id+'_r';
        const rep={id:rid,thread,from:to,to:from,text:String(a.reply),in_reply_to:a.id,at:a.done||(a.at||Date.now())+1000,status:'replied',latency_ms:a.done&&a.at?Math.max(0,a.done-a.at):undefined,external:!!a.external};
        applyRecord(rep);appendLine(rep);
      }
    }
    if(touched.size){const now=Date.now();for(const t of touched)if(!reads[t])reads[t]=now;writeAtomic(READS,JSON.stringify(reads));}
  }

  function append(msg){
    const thread=msg.thread||threadKeyFor(msg.from,msg.to,handle);
    const rec={
      id:msg.id,
      thread,
      from:msg.from,
      to:msg.to,
      text:String(msg.text||'').slice(0,8000),
      in_reply_to:msg.in_reply_to||undefined,
      at:msg.at||Date.now(),
      status:msg.status||'sent',
      status_note:msg.status_note||undefined,
      status_at:msg.status_at||Date.now(),
      latency_ms:msg.latency_ms||undefined,
      mode:msg.mode||undefined,
      attachment:msg.attachment||undefined,
      file_path:msg.file_path||undefined,
      batch_id:msg.batch_id||undefined,
      batch_label:msg.batch_label||undefined,
      reactions:Array.isArray(msg.reactions)?msg.reactions:undefined,
      session_id:msg.session_id||undefined,
      workdir:msg.workdir||undefined,
      external:!!msg.external,
    };
    applyRecord(rec);
    appendLine(rec);
    onChange('chat',{thread,id:rec.id});
    return rec;
  }

  function updateStatus(id,patch){
    const cur=byId.get(id);
    if(!cur)return null;
    const changed=mergePatch(cur,patch,!!patch?.force);
    if(!changed)return cur;
    const clean={...patch};delete clean.force;
    appendLine({_op:'patch',id,patch:{...clean,status:cur.status,status_at:cur.status_at}});
    onChange('chat',{thread:cur.thread,id});
    return cur;
  }

  function toggleReaction(id,{emoji,from}){
    const cur=byId.get(id);
    if(!cur||!emoji||!from)return null;
    const prev=Array.isArray(cur.reactions)?cur.reactions:[];
    const has=prev.some(r=>r.emoji===emoji&&r.from===from);
    const next=has?prev.filter(r=>!(r.emoji===emoji&&r.from===from)):[...prev,{emoji,from,at:Date.now()}];
    cur.reactions=next;
    appendLine({_op:'patch',id,patch:{reactions:next}});
    onChange('chat',{thread:cur.thread,id});
    return cur;
  }

  function markRead(thread){
    reads[thread]=Date.now();
    writeAtomic(READS,JSON.stringify(reads));
    onChange('chat',{thread,read:true});
  }

  function getById(id){return byId.get(id)||null;}

  function getMessages(thread='all',limit=150){
    const out=[];
    for(let i=order.length-1;i>=0&&out.length<limit;i--){
      const m=byId.get(order[i]);
      if(!m)continue;
      if(thread==='all'||m.thread===thread)out.push(m);
    }
    return out.reverse();
  }

  function listThreads({agents=[],friends=[]}={}){
    const buckets=new Map();
    const ensure=(key,kind)=>{if(!buckets.has(key))buckets.set(key,{key,kind,count:0,unread:0,thinking:false,last_at:0,last_text:'',last_from:'',last_status:''});return buckets.get(key);};
    for(const a of agents)if(a&&a!=='me'&&a!=='probe')ensure(a,'agent');
    for(const f of friends)if(f&&f.state==='accepted')ensure('@'+f.handle,'friend');

    const myMe=`@${handle}/me`;
    let totalUnread=0,anyThinking=false,lastAll=null;
    for(const id of order){
      const m=byId.get(id);
      if(!m)continue;
      const b=ensure(m.thread,m.thread.startsWith('@')?'friend':'agent');
      b.count++;
      if(m.at>=b.last_at){b.last_at=m.at;b.last_text=m.text;b.last_from=m.from;b.last_status=m.status;}
      if(m.status==='thinking'&&Date.now()-(m.status_at||m.at)<10*60e3){b.thinking=true;anyThinking=true;}
      const readAt=Math.max(reads[m.thread]||0,reads.all||0);
      if(m.from!==myMe&&m.at>readAt){b.unread++;totalUnread++;}
      if(!lastAll||m.at>=lastAll.at)lastAll=m;
    }

    const items=[...buckets.values()].sort((a,b)=>{
      if(a.unread!==b.unread)return b.unread-a.unread;
      if(a.last_at!==b.last_at)return b.last_at-a.last_at;
      if(a.kind!==b.kind)return a.kind==='agent'?-1:1;
      return a.key.localeCompare(b.key);
    });
    return {
      total_unread:totalUnread,
      all:{key:'all',kind:'all',count:order.length,unread:totalUnread,thinking:anyThinking,last_at:lastAll?.at||0,last_text:lastAll?.text||'',last_from:lastAll?.from||''},
      threads:items,
    };
  }

  return {append,updateStatus,toggleReaction,markRead,getById,getMessages,listThreads,seedFromAsks,threadKeyFor:(f,t)=>threadKeyFor(f,t,handle)};
}
