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
import {createHash} from 'node:crypto';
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
// meta-fail-once fails one write and is then removed: 'new-id' the write that replaces the job's
// send_id, 'confirm' the write that first marks it dispatched or confirmed.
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
const eio=()=>Object.assign(new Error('EIO: fixture write failure'),{code:'EIO'});
const job=text=>{try{return JSON.parse(String(text)).job||{};}catch{return {};}};
fs.writeFileSync=function(file,data){
  if(String(file).includes('task-meta.json')){
    if(fs.existsSync(path.join(process.env.HOME,'meta-fail')))throw eio();
    const once=read('meta-fail-once','');
    if(once){
      const next=job(data),cur=job(read('task-meta.json','{}'));
      const hit=once==='new-id'?!!cur.send_id&&!!next.send_id&&next.send_id!==cur.send_id
        :once==='confirm'?(next.dispatched===true&&cur.dispatched!==true)||(!!next.confirmed_send_id&&next.confirmed_send_id!==cur.confirmed_send_id):false;
      if(hit){fs.rmSync(path.join(process.env.HOME,'meta-fail-once'));throw eio();}
    }
  }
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
  const rows=new Map(),attempts=[],held=[],created=[];
  const commit=m=>{for(const c of m.copies){const k=m.id+':'+c.to_home;if(!rows.has(k))rows.set(k,{id:m.id,body:A.open(device,c.envelope,device.sign_pub).body});}};
  const relay=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    let body={ok:true,homes:[],tasks:[]};
    if(req.url==='/v2/identity/fixture')body={identity_key:identity.pub,homes:[{home_id:'local',cert}]};
    if(req.url==='/v2/inbox')body={messages:[]};
    if(req.url==='/v2/task/create')created.push({...JSON.parse(raw),state:'open'});
    if(req.url==='/v2/task/list')body={tasks:[{id:'job',to_agent:'claude',state:'open'},...created]};
    if(req.url==='/v2/send'){const m=JSON.parse(raw);if(m.to_agent==='claude'){
      const fault=f.faults.length?f.faults.shift():f.outage;
      attempts.push({id:m.id,minute:f.minute,fault:fault||'ok'});
      if(fault==='503'){res.statusCode=503;return res.end('{"error":"Service unavailable"}');}
      // relay/worker.js answers 4xx (fail()) before it stores anything.
      if(fault==='403'){res.statusCode=403;return res.end('{"error":"Not allowed"}');}
      if(fault==='drop-before')return req.socket.destroy();
      if(fault==='drop-after'){commit(m);return req.socket.destroy();}
      if(fault==='hang'||fault==='commit-hang'){if(fault==='commit-hang')commit(m);held.push({m,res});return;}
      commit(m);body={id:m.id,status:'accepted'};
    }}
    res.end(JSON.stringify(body));
  });
  relay.listen(0,'127.0.0.1');await once(relay,'listening');
  let child,port;
  const f={dir,read,rows,attempts,faults:[],outage:null,minute:0,received:[],
    // A receiving home: takes each new row once and acks it. Acked rows stay on the relay (relay/worker.js
    // /v2/ack only sets acked=1), so a later send under the same id is still ignored.
    drain(){for(const r of rows.values())if(!r.acked){r.acked=true;f.received.push(r);}return f.received;},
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
    async call(route,body){
      const r=await fetch('http://127.0.0.1:'+port+'/api/'+route,{method:'POST',headers:{'x-aim-token':'fixture'},body:JSON.stringify(body)});
      return {status:r.status,body:await r.json().catch(()=>null)};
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
    if(change==='edited'){
      assert.equal(f.delivered().length,1);assert.equal(f.delivered()[0].body.task.text,'edited text','only the new body goes out');
      assert.notEqual(f.delivered()[0].id,first,'new content, new id');
    }else if(change==='run now'){
      // Run now resends the refused attempt under its id; the idle queue sends nothing after it.
      assert.equal(f.delivered().length,1,'only the run-now send');assert.equal(f.attempts.length,2);
      assert.equal(f.events('idle_task_dispatched').length,0,'no idle send after Run now');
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
  assert.equal(list.tasks.find(x=>x.id==='job')?.delivery,'unconfirmed','and no longer promises an idle run');
  // Run now still works after the stop.
  f.outage=null;
  assert.ok(await f.api('task/run-now',{id:'job'}));
  for(let i=0;i<3;i++)await f.step();
  assert.equal(f.delivered().length,1);
});

// Run now. The "Idle task not sent" notice points users here, so it must not deliver a task twice.
const OK={ok:true,id:'job',to_agent:'claude'};
const runNow=f=>f.call('task/run-now',{id:'job'});
const settle=async f=>{for(let i=0;i<3;i++)await f.step();return f.drain();};
const ranNow=f=>{const j=f.job();assert.equal(j.dispatched,true,'Run now marks it dispatched');assert.equal(j.defer,undefined,'Run now clears defer');};

test('Run now after an accepted send whose reply was lost delivers once, even after the receiver acked it',async t=>{
  const f=await fixture(t);
  f.faults.push('drop-after');
  await f.step();
  const j=f.job();
  assert.equal(j.sending,false);assert.notEqual(j.dispatched,true);assert.ok(j.last_error,'the attempt looks failed');
  assert.equal(f.drain().length,1,'the receiver drained and acked the first copy');
  const r=await runNow(f);
  assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
  assert.equal((await settle(f)).length,1,'the recipient got one message');
  assert.equal(f.attempts.length,2);assert.equal(ids(f).size,1,'Run now reused the attempt id');
});

for(const fault of ['hang','commit-hang'])
  test(`Run now while an idle send is in flight (${fault}) does not start a second send`,async t=>{
    const f=await fixture(t);
    f.faults.push(fault);
    await f.tick();
    await f.until(()=>f.held()===1,'send in flight');
    const r=await runNow(f);
    assert.equal(r.status,409);assert.match(r.body.error,/already being sent/);
    assert.equal(f.job().defer,'idle','the task stays as it was');
    assert.equal(f.attempts.length,1,'no second send');
    f.release();
    await f.until(dispatched(f),'idle send accepted');
    assert.equal((await settle(f)).length,1,'the recipient got one message');
    assert.equal(f.attempts.length,1);
  });

test('Run now after a crash mid-send (relay committed) resends under the same id',async t=>{
  const f=await fixture(t);
  f.faults.push('commit-hang');
  await f.tick();
  await f.until(()=>f.held()===1,'send in flight');
  await f.kill('SIGKILL');
  await f.start();
  assert.equal(f.job().sending,true,'left in progress by the crash');
  const r=await runNow(f);
  assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
  assert.equal((await settle(f)).length,1,'the recipient got one message');
  assert.equal(ids(f).size,1);
});

test('overlapping Run now clicks send once',async t=>{
  const f=await fixture(t);
  f.write('idle-s','0');
  f.faults.push('hang');
  const first=runNow(f);
  await f.until(()=>f.held()===1,'first click in flight');
  const second=await runNow(f);
  assert.equal(second.status,409);assert.match(second.body.error,/already being sent/);
  assert.equal(f.attempts.length,1,'the second click sends nothing');
  f.release();
  const r=await first;
  assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
  assert.equal((await settle(f)).length,1,'the recipient got one message');
  assert.equal(f.attempts.length,1);
});

test('Run now after a refused send delivers it once',async t=>{
  const f=await fixture(t);
  f.faults.push('503');
  await f.step();
  assert.equal(f.delivered().length,0);
  const r=await runNow(f);
  assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
  const got=await settle(f);
  assert.equal(got.length,1,'delivered once');assert.equal(got[0].body.task.id,'job');
  assert.equal(f.attempts.length,2);
});

test('a deliberate Run now after a confirmed send is a new run',async t=>{
  const f=await fixture(t);
  await f.step();
  await f.until(dispatched(f),'idle send accepted');
  assert.equal(f.drain().length,1);
  for(let n=2;n<=3;n++){
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
    assert.equal((await settle(f)).length,n,'each repeat is a new message');
  }
  assert.equal(ids(f).size,3,'each run has its own id');
});

test('Run now on an edited task sends the new content once',async t=>{
  const f=await fixture(t);
  f.faults.push('drop-after');
  await f.step();
  const first=f.attempts[0].id;
  f.write('task-meta.json',JSON.stringify({job:{...f.job(),text:'edited text'}}));
  const r=await runNow(f);
  assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
  const got=await settle(f);
  const edited=got.filter(m=>m.body.task.text==='edited text');
  assert.equal(edited.length,1,'the new content arrives once');assert.notEqual(edited[0].id,first,'new content, new id');
  assert.equal(got.filter(m=>m.body.task.text==='local fixture').length,1,'the old content never twice');
});

for(const meta of ['idle job','task without meta'])
  test(`Run now on an untouched ${meta} works as before`,async t=>{
    const f=await fixture(t);
    f.write('idle-s','0');
    if(meta==='task without meta')f.write('task-meta.json','{}');
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
    const got=await settle(f);
    // The id is saved before the send (so a retry could reuse it) and is the task's content id.
    assert.equal(got.length,1);assert.equal(got[0].id,f.job().send_id,'the saved id');assert.match(got[0].id,/^it_/);
    assert.deepEqual(got[0].body.task,{id:'job',title:meta==='idle job'?'Idle job':'Task',text:meta==='idle job'?'local fixture':'Task'});
    assert.equal(f.attempts.length,1);assert.equal(f.events('task_run_now').length,1);
  });

// A Run now that the relay did not confirm. The task stays not dispatched, keeps its id and is
// offered again in Tasks with the error; the idle queue does not resend a send the user asked for.
const listed=async f=>(await f.api('task/list',{})).tasks.find(x=>x.id==='job');
// Snapshot right after a failed click; checkFailed can run later, so a test can first check deliveries.
const failedClick=async(f,r)=>({r,j:f.job(),row:await listed(f)});
const checkFailed=({r,j,row})=>{
  assert.ok(r.status>=500,'the click reports the failure');
  assert.notEqual(j.dispatched,true,'not marked dispatched');
  assert.equal(row.defer,'idle','Tasks still shows Run now');assert.equal(row.idle_send,'failed');assert.ok(row.last_error);
  assert.equal(row.delivery,'unconfirmed','Tasks shows it as not confirmed, not as an idle run');
  assert.equal(j.manual_failed,true);assert.ok(j.last_error);assert.equal(j.sending,false);assert.ok(j.send_id,'the id is kept');
  assert.match(r.body.error,/not be retried automatically/);
  // The relay may have stored it before the reply was lost: the error must not claim it was not sent.
  assert.match(r.body.error,/^Delivery not confirmed: .*may have been delivered/);assert.doesNotMatch(r.body.error,/not sent/i);
};
const failedRunNow=async(f,r)=>checkFailed(await failedClick(f,r));

for(const fault of ['503','drop-before'])
  test(`a Run now that fails (${fault==='503'?'503':'dropped before commit'}) after a refused idle send stays runnable, idle ticks leave it, a later Run now delivers once`,async t=>{
    const f=await fixture(t);
    f.faults.push('503',fault);
    await f.step();
    assert.equal(f.attempts.length,1,'the refused idle send');
    await failedRunNow(f,await runNow(f));
    for(let i=0;i<12;i++)await f.step();
    assert.equal(f.attempts.length,2,'idle ticks do not resend a manual send');
    assert.equal(f.events('idle_task_send_failed').length,1);
    assert.equal((await listed(f)).defer,'idle','still runnable after the ticks');
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);assert.equal(f.job().manual_failed,undefined);
    assert.equal((await settle(f)).length,1,'delivered once');
    assert.equal(ids(f).size,1,'every attempt used one id');
    assert.equal((await listed(f)).defer,undefined,'Run now is gone once it was confirmed');
  });

for(const {auto,acked} of [{auto:true,acked:true},{auto:false,acked:false}])
  test(`a Run now whose reply is lost, then a second click, delivers once (${auto?'after a refused idle send, ':''}receiver ${acked?'already acked':'not drained yet'})`,async t=>{
    const f=await fixture(t);
    if(auto){f.faults.push('503');await f.step();}else f.write('idle-s','0');
    f.faults.push('drop-after');
    const lost=await failedClick(f,await runNow(f));
    assert.equal(f.delivered().length,1,'the relay committed the first click');
    if(acked)assert.equal(f.drain().length,1,'the receiver took and acked it');
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);
    assert.equal((await settle(f)).length,1,'the recipient got one message');
    assert.equal(ids(f).size,1,'the second click reused the id');
    checkFailed(lost);ranNow(f);
  });

test('a Run now cut off by a crash is offered again and resent under its id',async t=>{
  const f=await fixture(t);
  f.write('idle-s','0');
  f.faults.push('commit-hang');
  const first=runNow(f).catch(()=>null);
  await f.until(()=>f.held()===1,'Run now in flight');
  await f.kill('SIGKILL');await first;
  await f.start();
  assert.notEqual(f.job().dispatched,true,'not confirmed');
  assert.equal((await listed(f)).defer,'idle','Tasks offers Run now again');
  const r=await runNow(f);
  assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
  assert.equal((await settle(f)).length,1,'the recipient got one message');assert.equal(ids(f).size,1);
});

test('a confirmed Run now, then deliberate repeats, are new runs; a lost repeat is retried under its own id',async t=>{
  const f=await fixture(t);
  f.write('idle-s','0');
  for(let n=1;n<=2;n++){
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
    assert.equal((await settle(f)).length,n,'each confirmed repeat is a new message');
  }
  assert.equal(ids(f).size,2,'two runs, two ids');
  f.faults.push('drop-after');
  const lost=await failedClick(f,await runNow(f));
  const r=await runNow(f);
  assert.equal(r.status,200);
  assert.equal((await settle(f)).length,3,'the lost repeat arrives once');
  assert.equal(ids(f).size,3);
  checkFailed(lost);ranNow(f);
});

test('a task edited after a failed Run now sends only the new content, once',async t=>{
  const f=await fixture(t);
  f.write('idle-s','0');
  f.faults.push('503');
  const refused=await failedClick(f,await runNow(f));
  f.write('task-meta.json',JSON.stringify({job:{...f.job(),text:'edited text'}}));
  f.faults.push('drop-after');
  const lost=await failedClick(f,await runNow(f));
  const r=await runNow(f);
  assert.equal(r.status,200);
  const got=await settle(f);
  assert.equal(got.length,1,'one message');assert.equal(got[0].body.task.text,'edited text');
  checkFailed(refused);checkFailed(lost);ranNow(f);
  assert.notEqual(lost.j.send_id,refused.j.send_id,'new content, new id');
});

test('a list refresh while a Run now is in flight hides Run now, and a second click is refused',async t=>{
  const f=await fixture(t);
  f.write('idle-s','0');
  f.faults.push('hang');
  const first=runNow(f);
  await f.until(()=>f.held()===1,'first click in flight');
  assert.equal((await listed(f)).defer,undefined,'no Run now while it is being sent');
  const second=await runNow(f);
  assert.equal(second.status,409);
  f.release();
  assert.equal((await first).status,200);
  assert.equal((await settle(f)).length,1);assert.equal(f.attempts.length,1);
});

// A deliberate repeat after a confirmed send. Its new id must be chosen and stored in one write: if
// that write fails, the task stays confirmed under its old id, and the next click is again a new run.
// Resending the confirmed id instead would be dropped by the relay, so the repeat would never run.
const firstSend={
  async idle(f){await f.step();await f.until(dispatched(f),'idle send accepted');},
  async 'Run now'(f){f.write('idle-s','0');const r=await runNow(f);assert.equal(r.status,200);assert.deepEqual(r.body,OK);},
};
for(const route of ['idle','Run now'])
  for(const mode of ['no write failure','write failure','write failure, restart','write failure, then a lost reply'])
    test(`a repeat Run now after a confirmed ${route} send (${mode}) is a new run, delivered once`,async t=>{
      const f=await fixture(t);
      await firstSend[route](f);
      assert.equal(f.drain().length,1,'the first run arrived');
      assert.equal((await listed(f)).delivery,undefined,'a confirmed task is not shown as unconfirmed');
      const before=f.job();
      // Snapshots are checked after the deliveries, so on the old code the test fails on the message count.
      let failed,lost;
      if(mode!=='no write failure'){
        f.write('meta-fail-once','new-id');
        const r=await runNow(f);
        failed={r,consumed:!f.read('meta-fail-once'),attempts:f.attempts.length,j:f.job(),row:await listed(f)};
        if(mode==='write failure, restart'){await f.kill();await f.start();}
      }
      if(mode==='write failure, then a lost reply'){
        f.faults.push('drop-after');
        lost=await failedClick(f,await runNow(f));
      }
      const r=await runNow(f);
      assert.equal(r.status,200);
      assert.equal((await settle(f)).length,2,'the repeat reached the recipient, once');
      assert.equal(ids(f).size,2,'two runs, two ids');
      assert.ok(!f.attempts.slice(1).some(a=>a.id===before.send_id),'the confirmed id is never resent');
      assert.deepEqual(r.body,OK);ranNow(f);
      if(failed){
        assert.ok(failed.consumed,'the write that stores the new id failed');
        assert.equal(failed.r.status,502);assert.equal(failed.attempts,1,'nothing was sent');
        assert.deepEqual(failed.j,before,'the task is unchanged: still confirmed, no new id');
        assert.equal(failed.row.delivery,undefined,'still listed as confirmed');
        assert.match(failed.r.body.error,/^Not sent: the task could not be saved/);
      }
      if(lost){checkFailed(lost);assert.notEqual(lost.j.send_id,before.send_id,'the repeat has its own id');}
    });

// The relay confirmed the send but recording that failed. In this session the daemon still knows it
// was confirmed, so the next click is a new run, not a retry the relay would drop.
for(const route of ['idle','Run now'])
  test(`a confirmed ${route} send whose confirmation write fails is not resent as a retry`,async t=>{
    const f=await fixture(t);
    f.write('meta-fail-once','confirm');
    // Not f.step(): it waits for sending:false, which is the write that fails here.
    if(route==='idle')await f.tick();
    else{f.write('idle-s','0');const r=await runNow(f);assert.equal(r.status,200);assert.deepEqual(r.body,OK);}
    await f.until(()=>!f.read('meta-fail-once'),'confirmation write failed');await wait(200);
    assert.equal(f.drain().length,1,'the first run arrived');
    assert.notEqual(f.job().dispatched,true,'the failed write left it unrecorded');
    if(route==='Run now')assert.equal((await listed(f)).delivery,undefined,'not shown as unconfirmed');
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
    assert.equal((await settle(f)).length,2,'the repeat reached the recipient');
    assert.equal(ids(f).size,2,'the repeat has a new id');
  });

// The confirmation write failed and the daemon restarted, so the in-memory marker is gone too. Nothing
// on disk says the send was confirmed, so it is treated as unconfirmed and resent under the same id:
// one delivery relies on the relay's dedupe (one row per id and home, kept about 24 h) and the
// receiver's handled ids (its last 2,000). Once that retry is confirmed, a repeat is a new run.
for(const [route,retry] of [['idle','idle tick'],['idle','Run now'],['Run now','Run now']])
  test(`a confirmed ${route} send whose confirmation write failed, then a restart: an unchanged ${retry} reuses the id and is delivered once; a repeat after that is a new run`,async t=>{
    const f=await fixture(t);
    f.write('meta-fail-once','confirm');
    if(route==='idle')await f.tick();
    else{f.write('idle-s','0');const r=await runNow(f);assert.equal(r.status,200);assert.deepEqual(r.body,OK);}
    await f.until(()=>!f.read('meta-fail-once'),'confirmation write failed');await wait(200);
    assert.equal(f.drain().length,1,'the first run arrived');
    const first=f.attempts[0].id;
    await f.kill();await f.start();
    assert.notEqual(f.job().dispatched,true,'nothing on disk says it was confirmed');assert.equal(f.job().send_id,first);
    if(route==='Run now')assert.equal((await listed(f)).delivery,'unconfirmed','offered again as not confirmed');
    if(retry==='Run now'){f.write('idle-s','0');const r=await runNow(f);assert.equal(r.status,200);assert.deepEqual(r.body,OK);}
    else{await f.step();await f.until(dispatched(f),'idle retry after the restart');}
    assert.equal((await settle(f)).length,1,'the retry was deduplicated: still one message');
    assert.equal(f.attempts.length,2);assert.equal(ids(f).size,1,'the retry reused the id');
    // Now the confirmation is on disk: a deliberate repeat is a new run with a fresh id.
    const r=await runNow(f);
    assert.equal(r.status,200);assert.deepEqual(r.body,OK);ranNow(f);
    assert.equal((await settle(f)).length,2,'the deliberate repeat arrived');
    assert.equal(ids(f).size,2,'with its own id');assert.notEqual(f.attempts.at(-1).id,first);
  });

// Renames. Tasks renames through /api/task/rename (task-titles.json), and the list shows that title.
// A send uses it too, unless an earlier send may already have been accepted: that send is retried
// under its id with the title it had, so the receiver never gets the task twice, and the list says
// which title it still goes out as. A send that was never made, was confirmed or was refused outright
// (4xx) uses the new title.
const metaOf=(f,id)=>JSON.parse(f.read('task-meta.json')||'{}')[id];
// task/create's own result for a title-only idle task (no text).
const titleOnly=f=>{f.write('task-meta.json',JSON.stringify({job:{...JOB,text:'',from:'claude',created_at:Date.now()}}));f.write('task-titles.json',JSON.stringify({job:'Idle job'}));};
const rename=async(f,title,id='job')=>{const r=await f.call('task/rename',{id,title});assert.equal(r.status,200);};
const contentId=(title,text)=>'it_'+createHash('sha256').update(JSON.stringify(['job','claude',title,text])).digest('hex').slice(0,32);
const sendBy={
  async 'idle tick'(f){for(let i=0;i<4&&!f.job()?.dispatched;i++)await f.step();assert.equal(f.job().dispatched,true,'the idle queue sent it');},
  async 'Run now'(f){f.write('idle-s','0');const r=await runNow(f);assert.equal(r.status,200);assert.deepEqual(r.body,OK);},
};

for(const route of ['idle tick','Run now'])
  test(`a title-only idle task renamed before it is sent goes out under the new title (${route})`,async t=>{
    const f=await fixture(t);
    f.write('task-meta.json','{}');
    if(route==='Run now')f.write('idle-s','0');
    const c=await f.call('task/create',{to_agent:'claude',defer:'idle',title:'Idle job'});
    assert.equal(c.status,200);const id=c.body.id;
    await rename(f,'Updated title',id);
    const row=(await f.api('task/list',{})).tasks.find(x=>x.id===id);
    assert.equal(row.title,'Updated title');assert.equal(row.sends_as,undefined,'nothing was sent yet');
    if(route==='Run now'){const r=await f.call('task/run-now',{id});assert.equal(r.status,200);}
    else{for(let i=0;i<4&&!metaOf(f,id)?.dispatched;i++)await f.step();assert.equal(metaOf(f,id).dispatched,true);}
    const got=await settle(f);
    assert.equal(got.length,1,'one message');
    // Run now falls back to the title as the text; the idle queue sends a title-only task with empty text.
    assert.deepEqual(got[0].body.task,{id,title:'Updated title',text:route==='Run now'?'Updated title':''});
    assert.equal(f.attempts.length,1);
  });

for(const route of ['idle tick','Run now'])
  test(`renaming a task that has its own text changes only the title (${route})`,async t=>{
    const f=await fixture(t);
    f.write('task-titles.json',JSON.stringify({job:'Idle job'}));
    await rename(f,'Updated title');
    await sendBy[route](f);
    const got=await settle(f);
    assert.equal(got.length,1);assert.deepEqual(got[0].body.task,{id:'job',title:'Updated title',text:'local fixture'});
  });

for(const route of ['idle tick','Run now'])
  test(`a title-only task that was not renamed is sent exactly as before (${route})`,async t=>{
    const f=await fixture(t);
    titleOnly(f);
    assert.equal((await listed(f)).sends_as,undefined);
    await sendBy[route](f);
    const got=await settle(f),text=route==='Run now'?'Idle job':'';
    assert.equal(got.length,1);assert.deepEqual(got[0].body.task,{id:'job',title:'Idle job',text});
    assert.equal(got[0].id,contentId('Idle job',text),'the same content id as before this change');
  });

for(const fault of ['drop-after','503','crash'])
  for(const retry of ['idle tick','Run now'])
    test(`a rename after a send that may have been accepted (${fault}) keeps that send's title and id; the new title goes out on the next run (${retry})`,async t=>{
      const f=await fixture(t);
      titleOnly(f);
      if(fault==='crash'){
        f.faults.push('commit-hang');await f.tick();await f.until(()=>f.held()===1,'send in flight');
        await f.kill('SIGKILL');await f.start();
      }else{f.faults.push(fault);await f.step();}
      assert.equal(f.attempts.length,1);assert.notEqual(f.job().dispatched,true,'not confirmed');
      const first=f.attempts[0].id;
      await rename(f,'Updated title');
      const row=await listed(f);
      await sendBy[retry](f);
      let got=await settle(f);
      assert.equal(got.length,1,'one message, not one per title');assert.equal(got[0].body.task.title,'Idle job');
      assert.ok(f.attempts.every(a=>a.id===first),'every attempt used the first id');
      const after=await listed(f);
      const r=await runNow(f);
      assert.equal(r.status,200);ranNow(f);
      got=await settle(f);
      assert.equal(got.length,2,'a deliberate run after the confirmation');
      assert.deepEqual(got[1].body.task,{id:'job',title:'Updated title',text:'Updated title'});assert.equal(ids(f).size,2);
      // Checked after the deliveries, so on the old code this fails on the new title above.
      assert.equal(row.title,'Updated title');assert.equal(row.sends_as,'Idle job','Tasks says the retry keeps the sent title');
      assert.equal(after.sends_as,undefined,'confirmed: the rename applies to the next run');
    });

for(const retry of ['idle tick','Run now'])
  test(`a rename after a send the relay refused outright (403) sends the new title under a new id (${retry})`,async t=>{
    const f=await fixture(t);
    titleOnly(f);
    f.faults.push('403');await f.step();
    assert.equal(f.attempts.length,1);
    const first=f.attempts[0].id,refused=f.job().send_refused;
    await rename(f,'Updated title');
    const row=await listed(f);
    await sendBy[retry](f);
    const got=await settle(f);
    assert.equal(got.length,1);assert.equal(got[0].body.task.title,'Updated title');
    assert.notEqual(got[0].id,first,'new content, new id');
    assert.equal(refused,true,'recorded as refused outright');assert.equal(row.sends_as,undefined,'nothing can have been accepted');
  });

test('a 403 on a retry does not hide an earlier send that may have been accepted',async t=>{
  const f=await fixture(t);
  titleOnly(f);
  f.faults.push('drop-after','403');
  await f.step();await f.step();
  assert.equal(f.attempts.length,2);assert.equal(ids(f).size,1);assert.notEqual(f.job().send_refused,true);
  await rename(f,'Updated title');
  const row=await listed(f);
  await sendBy['idle tick'](f);
  const got=await settle(f);
  assert.equal(got.length,1,'one message');assert.equal(got[0].body.task.title,'Idle job');assert.equal(ids(f).size,1);
  assert.equal(row.sends_as,'Idle job');
});

test('renamed before and after a lost send: the retry keeps the title that was sent',async t=>{
  const f=await fixture(t);
  titleOnly(f);
  await rename(f,'Second title');
  f.faults.push('drop-after');await f.step();
  assert.equal(f.delivered()[0].body.task.title,'Second title');
  await rename(f,'Third title');
  const row=await listed(f);
  await sendBy['Run now'](f);
  const got=await settle(f);
  assert.equal(got.length,1);assert.equal(got[0].body.task.title,'Second title');assert.equal(ids(f).size,1);
  assert.equal(row.sends_as,'Second title');
});
