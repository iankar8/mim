// An idle job goes out only after a fresh local pass while the Mac is still idle, on AC power,
// and the job is still queued. A pass from the job's own check must count on the same
// one-minute tick: with a short AIM_CANARY_EVERY_MS it expires before the next one.
// Real daemons with a fake CLI, a loopback relay, fake idle and power readings and a virtual clock.
import test from 'node:test';import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import os from 'node:os';import path from 'node:path';
const A=await import('../client/aim.mjs');await A.ready;
const T=mkdtempSync(path.join(os.tmpdir(),'aim-canidle-'));
test.after(()=>rmSync(T,{recursive:true,force:true}));
const MAIN=fileURLToPath(new URL('../home/main.mjs',import.meta.url));
const AWAY='1900',BACK='5',AC='AC Power',BATTERY="Now drawing from 'Battery Power'";

const CLAUDE=`#!/bin/sh
if [ "$1" = "--version" ]; then cat "$HOME/version" 2>/dev/null || echo "2.1.0 (Claude Code)"; exit 0; fi
IN=$(cat); echo llm >> "$HOME/llm.log"
while [ -f "$HOME/hold" ]; do sleep 0.05; done
if [ -f "$HOME/fail" ]; then echo '{"is_error":true,"result":"Not logged in · Please run /login"}'; exit 1; fi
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
// Mac idle and power come from files the test edits. Only interval timers and Date are virtual.
const PRELOAD=`
Object.defineProperty(process,'platform',{value:'darwin'});
const cp=require('node:child_process'),fs=require('node:fs'),path=require('node:path'),exec=cp.execFile;
const read=(name,fallback)=>{try{return fs.readFileSync(path.join(process.env.HOME,name),'utf8').trim();}catch{return fallback;}};
cp.execFile=function(file,args,opts,cb){
  if(file==='/usr/sbin/ioreg'){const s=read('idle-s','${AWAY}');return queueMicrotask(()=>cb(null,'"HIDIdleTime" = '+s+'000000000'));}
  if(file==='/usr/bin/pmset'){const p=read('power','${AC}');return queueMicrotask(()=>cb(null,p));}
  return exec.apply(this,arguments);
};
require('node:module').syncBuiltinESMExports();
const {mock}=require('node:test');
mock.timers.enable({apis:['Date','setInterval'],now:Date.now()});
process.on('message',ms=>{mock.timers.tick(ms);process.send('ticked');});
`;
const freePort=async()=>{const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(d=>s.close(d));return p;};

async function fixture(t,{every}={}){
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
  writeFileSync(file('task-meta.json'),JSON.stringify({job:{defer:'idle',to_agent:'claude',title:'Idle job',text:'local fixture',dispatched:false}}));
  const sends=[];
  const relay=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    let body={ok:true,homes:[],tasks:[]};
    if(req.url==='/v2/identity/fixture')body={identity_key:identity.pub,homes:[{home_id:'local',cert}]};
    if(req.url==='/v2/inbox')body={messages:[]};
    if(req.url==='/v2/send'){const m=JSON.parse(raw);if(m.to_agent==='claude')sends.push(m);}
    res.end(JSON.stringify(body));
  });
  relay.listen(0,'127.0.0.1');await once(relay,'listening');
  let child,port;
  const f={dir,read,sends,
    write:(name,data)=>writeFileSync(file(name),data),
    remove:name=>rmSync(file(name),{force:true}),
    llm:()=>read('llm.log').split('\n').filter(Boolean).length,
    job:()=>JSON.parse(read('task-meta.json')||'{}').job,
    saved:()=>JSON.parse(read('canary-state.json')||'{}').claude,
    async start(){
      port=await freePort();
      child=spawn(process.execPath,['--require',file('preload.cjs'),MAIN],{cwd:dir,stdio:['ignore','ignore','ignore','ipc'],
        env:{HOME:dir,PATH:file('bin')+':/usr/bin:/bin',AIM_HOME_DIR:dir,AIM_WORK_DIR:dir,AIM_KEY_NS:'fixture',AIM_AGENTS:'claude',
          AIM_PORT:String(port),AIM_RELAY:'http://127.0.0.1:'+relay.address().port,AIM_POLL_MS:'30000',AIM_SELFTEST:'0',
          AIM_AWAY_IDLE_S:'999999999',AIM_QUIET_HOURS:'',AIM_NO_UPDATE:'1',AIM_NO_TRACK:'1',AIM_NO_RELAUNCH:'1',
          AIM_NO_MCP_AUTOCONFIG:'1',AIM_PROJECTS_IDLE_SYNC:'0',...(every?{AIM_CANARY_EVERY_MS:String(every)}:{})}});
      await f.until(async()=>(await f.state())==='up','startup check');
    },
    async state(){
      const r=await fetch('http://127.0.0.1:'+port+'/api/status',{headers:{'x-aim-token':'fixture'}}).catch(()=>null);
      return r?.ok?(await r.json()).agents?.claude?.state:undefined;
    },
    async tick(){const ack=once(child,'message');child.send(60_000);await ack;},
    async until(fn,label,ms=8000){
      const end=Date.now()+ms;
      while(!(await fn())){
        assert.equal(child.exitCode,null,'daemon exited');assert.ok(Date.now()<end,'waiting for '+label);await wait(20);
      }
    },
    // A negative result needs the check to finish first; then give the gate time to decide.
    async settle(){await wait(600);},
    async kill(signal='SIGTERM'){
      if(child&&child.exitCode===null&&!child.signalCode){const exit=once(child,'exit');child.kill(signal);await exit;}
    },
    async request(route,body){
      const r=await fetch('http://127.0.0.1:'+port+'/api/'+route,{method:'POST',headers:{'x-aim-token':'fixture'},body:JSON.stringify(body)});
      assert.equal(r.status,200);return r.json();
    }
  };
  t.after(async()=>{f.remove('hold');await f.kill();relay.close();relay.closeAllConnections();});
  await f.start();
  return f;
}
const dispatched=f=>()=>f.sends.length>0&&f.job()?.dispatched===true;

for(const [every,checks] of [[8000,2],[60000,2],[90000,1],[undefined,1]])
  test(`a passing check sends the idle job once during minute one (AIM_CANARY_EVERY_MS=${every??'default'})`,async t=>{
    const f=await fixture(t,{every});
    assert.equal(f.llm(),1);assert.equal(f.sends.length,0);
    await f.tick();
    await f.until(dispatched(f),'dispatch at minute one');
    assert.equal(f.llm(),checks,every&&every<=60000?'one fresh check before sending':'the startup pass is still valid');
    for(let i=0;i<3;i++)await f.tick();
    await f.settle();
    assert.equal(f.sends.length,1,'no duplicate on later ticks');assert.equal(f.llm(),checks);
  });

test('a failed check never sends the job',async t=>{
  const f=await fixture(t,{every:8000});
  f.write('fail','1');
  await f.tick();
  await f.until(async()=>(await f.state())==='down','failed check');
  await f.settle();await f.tick();await f.settle();
  assert.equal(f.sends.length,0);assert.equal(f.job().dispatched,false);
});

test('a slow check that ends after the next tick sends the job once',async t=>{
  const f=await fixture(t,{every:8000});
  f.write('hold','1');
  await f.tick();
  await f.until(()=>f.llm()===2,'check started');
  await f.tick();await f.settle();
  assert.equal(f.llm(),2,'the second tick joins the running check');
  assert.equal(f.sends.length,0,'nothing goes out before the answer');
  f.remove('hold');
  await f.until(dispatched(f),'dispatch after the slow answer');
  for(let i=0;i<2;i++)await f.tick();
  await f.settle();
  assert.equal(f.sends.length,1,'both waiting ticks together send once');assert.equal(f.llm(),2);
});

test('a restart during the check sends nothing early, reuses the startup pass and sends once after a new check',async t=>{
  const f=await fixture(t,{every:60000});
  f.write('hold','1');
  await f.tick();
  await f.until(()=>f.llm()===2,'check started');
  await f.kill('SIGKILL');
  assert.equal(f.sends.length,0);assert.equal(f.job().dispatched,false);
  f.remove('hold');
  await f.start();
  assert.equal(f.llm(),2,'the restart itself sends no LLM prompt');
  assert.equal(f.sends.length,0,'an inherited pass cannot send the job');
  await f.tick();
  await f.until(dispatched(f),'dispatch after a new check');
  assert.equal(f.llm(),3);
  await f.tick();await f.settle();
  assert.equal(f.sends.length,1);
});

for(const broken of [false,true])
  test(`a CLI version change needs a new answer under the new key before sending${broken?' (new version broken)':''}`,async t=>{
    const f=await fixture(t,{every:8000});
    const before=f.saved();assert.ok(before?.key);
    f.write('version','2.2.0 (Claude Code)\n');
    if(broken)f.write('fail','1');
    await f.tick();
    await f.until(()=>f.saved()?.at>before.at,'new check');
    if(broken){
      await f.until(async()=>(await f.state())==='down','failed check');
      await f.settle();
      assert.equal(f.sends.length,0);assert.equal(f.job().dispatched,false);
    }else{
      await f.until(dispatched(f),'dispatch');
      assert.equal(f.sends.length,1);
    }
    assert.notEqual(f.saved().key,before.key);assert.equal(f.llm(),2);
  });

for(const change of ['user returns','AC unplugged','job cancelled','job run now'])
  test(`nothing is sent if the ${change.replace('job ','job is ')} during the check`,async t=>{
    const f=await fixture(t,{every:8000});
    f.write('hold','1');
    await f.tick();
    await f.until(()=>f.llm()===2,'check started');
    const before=f.saved().at;
    if(change==='user returns')f.write('idle-s',BACK);
    if(change==='AC unplugged')f.write('power',BATTERY);
    if(change==='job cancelled')f.write('task-meta.json','{}');
    if(change==='job run now'){await f.request('task/run-now',{id:'job'});assert.equal(f.sends.length,1);}
    f.remove('hold');
    await f.until(()=>f.saved().at>before,'check finished');
    await f.until(async()=>(await f.state())==='up','check passed');
    await f.settle();
    assert.equal(f.sends.length,change==='job run now'?1:0,'the gate sends nothing');
    if(change==='user returns'||change==='AC unplugged'){
      assert.equal(f.job().dispatched,false,'still queued');
      f.write('idle-s',AWAY);f.write('power',AC);
      await f.tick();
      await f.until(dispatched(f),'dispatch once idle on power again');
      assert.equal(f.llm(),3,'a new check for the later attempt');
    }
    await f.tick();await f.settle();
    assert.ok(f.sends.length<=1);
  });
