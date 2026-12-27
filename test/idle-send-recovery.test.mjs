// An idle task counts as dispatched only after the relay accepts it. A failed or lost send stays
// queued and is retried with the same message id, so the relay's per-home dedupe keeps it to one
// delivery. Retries back off, stop after a bounded number and say so.
// Real daemons with a fake CLI, a loopback relay that dedupes like relay/worker.js /v2/send
// (INSERT OR IGNORE on id + ':' + home), fake idle and power readings and a virtual clock.
import test from 'node:test';import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import os from 'node:os';import path from 'node:path';
const A=await import('../client/aim.mjs');await A.ready;
const T=mkdtempSync(path.join(os.tmpdir(),'aim-idlesend-'));
test.after(()=>rmSync(T,{recursive:true,force:true}));
const MAIN=fileURLToPath(new URL('../home/main.mjs',import.meta.url));
const AWAY='1900',AC='AC Power';

const CLAUDE=`#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
IN=$(cat); echo llm >> "$HOME/llm.log"
N=$(printf '%s' "$IN" | grep -o 'number [0-9]*' | head -1 | grep -o '[0-9]*')
echo "{\\"is_error\\":false,\\"result\\":\\"$N\\",\\"usage\\":{}}"
`;
const SECURITY=`#!/bin/sh
case "$1:$5" in
find-generic-password:fixture) /bin/cat "$HOME/secrets/fixture.json";;
find-generic-password:*) exit 44;;
*) exit 0;;
esac
`;
// Mac idle and power come from files. A file named meta-fail makes task-meta.json writes fail.
// Only interval timers and Date are virtual.
const PRELOAD=`
Object.defineProperty(process,'platform',{value:'darwin'});
const cp=require('node:child_process'),fs=require('node:fs'),path=require('node:path'),exec=cp.execFile,wfs=fs.writeFileSync;
const read=(name,fallback)=>{try{return fs.readFileSync(path.join(process.env.HOME,name),'utf8').trim();}catch{return fallback;}};
cp.execFile=function(file,args,opts,cb){
  if(file==='/usr/sbin/ioreg'){const s=read('idle-s','${AWAY}');return queueMicrotask(()=>cb(null,'"HIDIdleTime" = '+s+'000000000'));}
  if(file==='/usr/bin/pmset'){const p=read('power','${AC}');return queueMicrotask(()=>cb(null,p));}
  return exec.apply(this,arguments);
};
fs.writeFileSync=function(file){
  if(String(file).includes('task-meta.json')&&fs.existsSync(path.join(process.env.HOME,'meta-fail')))throw Object.assign(new Error('EIO: fixture write failure'),{code:'EIO'});
  return wfs.apply(this,arguments);
};
require('node:module').syncBuiltinESMExports();
const {mock}=require('node:test');
mock.timers.enable({apis:['Date','setInterval'],now:Date.now()});
process.on('message',ms=>{mock.timers.tick(ms);process.send('ticked');});
`;
const freePort=async()=>{const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(d=>s.close(d));return p;};
const JOB={defer:'idle',to_agent:'claude',title:'Idle job',text:'local fixture',dispatched:false};

async function fixture(t){
  const dir=mkdtempSync(path.join(T,'home-')),file=name=>path.join(dir,name);
  const read=name=>existsSync(file(name))?readFileSync(file(name),'utf8'):'';
  mkdirSync(file('bin'));mkdirSync(file('secrets'));
  writeFileSync(file('bin/claude'),CLAUDE,{mode:0o755});
  writeFileSync(file('bin/security'),SECURITY,{mode:0o700});
  writeFileSync(file('preload.cjs'),PRELOAD);
  const device=A.newDevice(),identity=A.newIdentity();
  const local={handle:'fixture',home_id:'local',agents:['claude']};
  const cert=A.certify(identity,{...local,sign_key:device.sign_pub,box_key:device.box_pub});
  writeFileSync(file('secrets/fixture.json'),JSON.stringify({...local,api_token:'fixture',account_token:'fixture',home:{...local,home_token:'fixture',device}}));
  writeFileSync(file('task-meta.json'),JSON.stringify({job:JOB}));
  // rows: what the relay committed, keyed like relay/worker.js. attempts: every /v2/send for the agent.
  const rows=new Map(),attempts=[],held=[];
  const commit=m=>{for(const c of m.copies){const k=m.id+':'+c.to_home;if(!rows.has(k))rows.set(k,{id:m.id,body:A.open(device,c.envelope,device.sign_pub).body});}};
  const relay=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    let body={ok:true,homes:[],tasks:[]};
    if(req.url==='/v2/identity/fixture')body={identity_key:identity.pub,homes:[{home_id:'local',cert}]};
    if(req.url==='/v2/inbox')body={messages:[]};
    if(req.url==='/v2/task/list')body={tasks:[{id:'job',to_agent:'claude',state:'open'}]};
    if(req.url==='/v2/send'){const m=JSON.parse(raw);if(m.to_agent==='claude'){
      const fault=f.faults.length?f.faults.shift():f.outage;
      attempts.push({id:m.id,minute:f.minute,fault:fault||'ok'});
      if(fault==='503'){res.statusCode=503;return res.end('{"error":"Service unavailable"}');}
      if(fault==='drop-before')return req.socket.destroy();
      if(fault==='drop-after'){commit(m);return req.socket.destroy();}
      if(fault==='hang'||fault==='commit-hang'){if(fault==='commit-hang')commit(m);held.push({m,res});return;}
      commit(m);body={id:m.id,status:'accepted'};
    }}
    res.end(JSON.stringify(body));
  });
  relay.listen(0,'127.0.0.1');await once(relay,'listening');
  let child,port;
  const f={dir,read,rows,attempts,faults:[],outage:null,minute:0,
    write:(name,data)=>writeFileSync(file(name),data),
    remove:name=>rmSync(file(name),{force:true}),
    job:()=>JSON.parse(read('task-meta.json')||'{}').job,
    events:outcome=>read('events.jsonl').split('\n').filter(Boolean).map(l=>JSON.parse(l)).filter(e=>e.outcome===outcome),
    delivered:()=>[...rows.values()],
    held:()=>held.length,
    release(){for(const {m,res} of held.splice(0)){commit(m);res.end(JSON.stringify({id:m.id,status:'accepted'}));}},
    async start(){
      port=await freePort();
      child=spawn(process.execPath,['--require',file('preload.cjs'),MAIN],{cwd:dir,stdio:['ignore','ignore','ignore','ipc'],
        env:{HOME:dir,PATH:file('bin')+':/usr/bin:/bin',AIM_HOME_DIR:dir,AIM_WORK_DIR:dir,AIM_KEY_NS:'fixture',AIM_AGENTS:'claude',
          AIM_PORT:String(port),AIM_RELAY:'http://127.0.0.1:'+relay.address().port,AIM_POLL_MS:'30000',AIM_SELFTEST:'0',
          AIM_AWAY_IDLE_S:'999999999',AIM_QUIET_HOURS:'',AIM_NO_UPDATE:'1',AIM_NO_TRACK:'1',AIM_NO_RELAUNCH:'1',
          AIM_NO_MCP_AUTOCONFIG:'1',AIM_PROJECTS_IDLE_SYNC:'0'}});
      await f.until(async()=>(await f.api('status'))?.agents?.claude?.state==='up','startup check');
    },
    async api(route,body){
      const r=await fetch('http://127.0.0.1:'+port+'/api/'+route,{method:body?'POST':'GET',headers:{'x-aim-token':'fixture'},body:body?JSON.stringify(body):undefined}).catch(()=>null);
      return r?.ok?r.json():undefined;
    },
    async tick(){f.minute++;const ack=once(child,'message');child.send(60_000);await ack;},
    // One tick, then wait until the attempt it may start has finished (or until nothing happens).
    async step(){const n=attempts.length;await f.tick();await wait(400);if(attempts.length>n)await f.until(()=>!f.job()?.sending||f.held(),'attempt settled');await wait(100);},
    async until(fn,label,ms=8000){
      const end=Date.now()+ms;
      while(!(await fn())){
        assert.equal(child.exitCode,null,'daemon exited');assert.ok(Date.now()<end,'waiting for '+label);await wait(20);
      }
    },
    async kill(signal='SIGTERM'){
      if(child&&child.exitCode===null&&!child.signalCode){const exit=once(child,'exit');child.kill(signal);await exit;}
    },
  };
  t.after(async()=>{await f.kill();relay.close();relay.closeAllConnections();});
  await f.start();
  return f;
}
const ids=f=>new Set(f.attempts.map(a=>a.id));
const dispatched=f=>()=>f.job()?.dispatched===true;

for(const fault of ['503','drop-before'])
  test(`a ${fault==='503'?'503':'connection drop'} before the relay accepts is retried and delivered once`,async t=>{
    const f=await fixture(t);
    f.faults.push(fault);
    await f.step();
    assert.equal(f.attempts.length,1);assert.equal(f.delivered().length,0,'nothing accepted');
    assert.notEqual(f.job().dispatched,true,'not marked dispatched without an accepted send');
    await f.step();
    await f.until(dispatched(f),'retry accepted');
    for(let i=0;i<3;i++)await f.step();
    assert.equal(f.delivered().length,1,'delivered exactly once');
    assert.equal(f.attempts.length,2);assert.equal(ids(f).size,1,'the retry reuses the message id');
    assert.equal(f.delivered()[0].body.task.id,'job');
  });

test('a drop after the relay committed (ambiguous) is retried under the same id and delivered once',async t=>{
  const f=await fixture(t);
  f.faults.push('drop-after');
  await f.step();
  assert.equal(f.delivered().length,1,'the relay committed it');
  for(let i=0;i<4;i++)await f.step();
  assert.ok(f.attempts.length<=2,'at most one retry');
  assert.equal(ids(f).size,1,'every attempt carries one id');
  assert.equal(f.delivered().length,1,'no duplicate delivery');
  assert.equal(f.job().dispatched,true);
});

for(const fault of ['hang','commit-hang'])
  test(`a crash while the send is in flight${fault==='commit-hang'?' after the relay committed':''} is retried once after restart under the same id`,async t=>{
    const f=await fixture(t);
    f.faults.push(fault);
    await f.tick();
    await f.until(()=>f.held()===1,'send in flight');
    await f.kill('SIGKILL');
    assert.notEqual(f.job().dispatched,true,'the crash leaves the task queued');
    await f.start();
    await f.step();
    await f.until(dispatched(f),'retry after restart');
    for(let i=0;i<3;i++)await f.step();
    assert.equal(f.delivered().length,1,'delivered once');
    assert.equal(f.attempts.length,2);assert.equal(ids(f).size,1,'same id after the restart');
  });

for(const change of ['cancelled','deleted','run now','edited'])
  test(`a task ${change} between attempts never sends the old body`,async t=>{
    const f=await fixture(t);
    f.faults.push('503');
    await f.step();
    assert.equal(f.attempts.length,1);
    const first=f.attempts[0].id;
    if(change==='cancelled')f.write('task-meta.json','{}');
    if(change==='deleted')assert.ok(await f.api('task/delete',{id:'job'}));
    if(change==='run now')assert.ok(await f.api('task/run-now',{id:'job'}));
    if(change==='edited')f.write('task-meta.json',JSON.stringify({job:{...f.job(),text:'edited text'}}));
    for(let i=0;i<5;i++)await f.step();
    const idle=f.delivered().filter(d=>d.id===first||d.id.startsWith('it_'));
    if(change==='edited'){
      assert.equal(f.delivered().length,1);assert.equal(f.delivered()[0].body.task.text,'edited text','only the new body goes out');
      assert.notEqual(f.delivered()[0].id,first,'new content, new id');
    }else if(change==='run now'){
      assert.equal(f.delivered().length,1,'only the run-now send');assert.equal(idle.length,0);
    }else{
      assert.equal(f.delivered().length,0,'nothing is sent');assert.equal(f.attempts.length,1,'no further attempts');
    }
  });

test('a task-meta write failure before the send sends nothing',async t=>{
  const f=await fixture(t);
  f.write('meta-fail','1');
  for(let i=0;i<3;i++)await f.step();
  assert.equal(f.attempts.length,0,'no send without the in-progress marker');
  f.remove('meta-fail');
  await f.step();
  await f.until(dispatched(f),'send once writes work');
  await f.step();
  assert.equal(f.delivered().length,1);assert.equal(f.attempts.length,1);
});

test('overlapping ticks while a send is in flight make one attempt',async t=>{
  const f=await fixture(t);
  f.faults.push('hang');
  await f.tick();
  await f.until(()=>f.held()===1,'send in flight');
  for(let i=0;i<4;i++){await f.tick();await wait(150);}
  assert.equal(f.attempts.length,1,'ticks during the send do not start another');
  f.release();
  await f.until(dispatched(f),'accepted');
  for(let i=0;i<3;i++)await f.step();
  assert.equal(f.attempts.length,1);assert.equal(f.delivered().length,1);
});

test('a persistent outage makes bounded, spaced attempts, then stops visibly',async t=>{
  const f=await fixture(t);
  f.outage='503';
  for(let i=0;i<30;i++)await f.step();
  const perMinute={};for(const a of f.attempts)perMinute[a.minute]=(perMinute[a.minute]||0)+1;
  assert.ok(Math.max(...Object.values(perMinute))<=1,'at most one attempt a minute');
  assert.equal(f.attempts.length,5,'bounded attempts');
  assert.equal(ids(f).size,1,'one id for every attempt');
  const mins=f.attempts.map(a=>a.minute);
  for(let i=2;i<mins.length;i++)assert.ok(mins[i]-mins[i-1]>=mins[i-1]-mins[i-2],'the gap grows');
  assert.equal(f.delivered().length,0);
  const job=f.job();assert.equal(job.send_failed,true);assert.notEqual(job.dispatched,true);assert.equal(job.sending,false);
  assert.equal(f.events('idle_task_send_stopped').length,1,'logged once');
  const st=await f.api('status');
  assert.ok(st.notices.some(n=>/not sent/i.test(n.title)),'a visible notice');
  const list=await f.api('task/list',{});
  assert.equal(list.tasks.find(x=>x.id==='job')?.idle_send,'failed','the task list shows the stop');
  // Run now still works after the stop.
  f.outage=null;
  assert.ok(await f.api('task/run-now',{id:'job'}));
  for(let i=0;i<3;i++)await f.step();
  assert.equal(f.delivered().length,1);
});
