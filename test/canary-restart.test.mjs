// A rapid daemon restart may reuse a real canary for the same CLI version for up to a minute;
// a failed, expired or other-version record must still canary at once.
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,chmodSync,readFileSync,existsSync,rmSync,symlinkSync,unlinkSync} from 'node:fs';import os from 'node:os';import path from 'node:path';
const T=mkdtempSync(path.join(os.tmpdir(),'aim-canrestart-'));mkdirSync(path.join(T,'bin'));mkdirSync(path.join(T,'home'));
const LOG=path.join(T,'calls.log');
writeFileSync(path.join(T,'bin','claude'),`#!/bin/sh
if [ "$1" = "--version" ]; then echo version >> "${LOG}.versions"; echo "\${FAKE_VER:-2.1.0 (Claude Code)}"; exit 0; fi
IN=$(cat); echo llm >> "${LOG}"
if [ "$FAKE_FAIL" = "quota" ]; then echo '{"is_error":true,"result":"usage limit reached"}'; exit 1; fi
if [ "$FAKE_FAIL" = "network" ]; then echo '{"is_error":true,"result":"network disconnected"}'; exit 1; fi
if [ -n "$FAKE_FAIL" ] || [ -f "$HOME/deny" ]; then echo '{"is_error":true,"result":"Not logged in · Please run /login"}'; exit 1; fi
printf '{"counter":%d}' "$$" > "$HOME/.claude.json"
N=$(printf '%s' "$IN" | grep -o 'number [0-9]*' | head -1 | grep -o '[0-9]*')
if [ -f "$HOME/wrong" ] && [ "$N" -ge 100 ]; then N=0; fi
echo "{\\"is_error\\":false,\\"result\\":\\"$N\\",\\"usage\\":{}}"`);chmodSync(path.join(T,'bin','claude'),0o755);
const home=path.join(T,'home'),bin=path.join(T,'bin');
writeFileSync(path.join(bin,'security'),`#!/bin/sh
case "$1:$5" in
find-generic-password:fixture) /bin/cat "$HOME/secrets/fixture.json";;
find-generic-password:*) exit 44;;
*) exit 0;;
esac
`,{mode:0o700});
Object.assign(process.env,{HOME:home,PATH:bin+':/usr/bin:/bin',AIM_HOME_DIR:home,AIM_AGENTS:'claude'});
for(const k of ['CLAUDE_CONFIG_DIR','AIM_AGENT_PREFIX','FAKE_VER','FAKE_FAIL','ANTHROPIC_MODEL','AIM_CLAUDE_LEAN'])delete process.env[k];
delete process.env.AIM_CANARY_EVERY_MS;
const SF=path.join(T,'home','canary-state.json');
const llmCalls=()=>existsSync(LOG)?readFileSync(LOG,'utf8').split('\n').filter(Boolean).length:0;
let gen=0;const restart=()=>import('../home/adapters.mjs?restart='+(++gen)); // fresh module = fresh in-memory canary cache
const boot=async()=>(await restart()).adapters.claude;
test.beforeEach(()=>rmSync(SF,{force:true}));
test.after(()=>rmSync(T,{recursive:true,force:true}));

test('restart reuses a recent canary pass for the same CLI version',async()=>{
  const start=llmCalls();assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),start+1,'first boot runs one real canary');
  const rec=JSON.parse(readFileSync(SF,'utf8')).claude;assert.equal(rec.ok,true);assert.ok(rec.at>0&&rec.key);
  for(let i=0;i<4;i++)assert.equal(await (await boot()).health(),true);
  assert.equal(llmCalls(),start+1,'4 rapid restarts send no LLM prompt');
});

test('a silent sign-out or quota loss cannot inherit six hours of health across restarts',async t=>{
  t.after(()=>{delete process.env.FAKE_FAIL;});
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  for(const fault of ['signout','quota']){
    rmSync(SF,{force:true});delete process.env.FAKE_FAIL;
    assert.equal(await (await boot()).health(),true);
    const pass=readFileSync(SF,'utf8'),calls=llmCalls();
    process.env.FAKE_FAIL=fault;
    now+=30_000;assert.equal(await (await boot()).health(),true);
    now+=29_999;
    const warm=await restart(),ad=warm.adapters.claude;
    assert.equal(await ad.health(),true);assert.equal(llmCalls(),calls);
    assert.equal(warm.canaryInfo('claude').every,60_000);
    assert.equal(readFileSync(SF,'utf8'),pass,'rapid restarts must not slide the deadline');
    now++;
    assert.equal(await ad.health(),false,'first due poll must check the inherited pass');
    assert.equal(llmCalls(),calls+1);
    assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false);
    assert.equal(warm.canaryInfo('claude').every,30*60e3,'normal failure retry cadence');
    writeFileSync(SF,pass);
    assert.equal(await (await boot()).health(),false,'a minute-old pass must be checked at startup');
    assert.equal(llmCalls(),calls+2);
  }
});

test('only the inherited pass expires early and a shorter configured interval wins',async t=>{
  t.after(()=>{delete process.env.AIM_CANARY_EVERY_MS;});
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const cold=await boot();assert.equal(await cold.health(),true);
  const warm=await restart(),ad=warm.adapters.claude,calls=llmCalls();
  assert.equal(await ad.health(),true);now+=10*60e3;
  assert.equal(await cold.health(),true);assert.equal(llmCalls(),calls,'the original process retains its cadence');
  assert.equal(await ad.health(),true);assert.equal(llmCalls(),calls+1);
  assert.equal(warm.canaryInfo('claude').every,6*3600e3);
  now+=10*60e3;assert.equal(await ad.health(),true);assert.equal(llmCalls(),calls+1);
  process.env.AIM_CANARY_EVERY_MS='900';
  assert.equal(ad.hasVerifiedCanary(),false,'the in-memory pass is now too old for idle dispatch');
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),calls+2);
  now+=900;assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),calls+3);
});
test('a new CLI version, an expired pass or a saved failure canaries at once',async()=>{
  await (await boot()).health();
  process.env.FAKE_VER='2.2.0 (Claude Code)';const n0=llmCalls();
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+1,'version change re-canaries');
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+1,'and the new pass is reused');
  const s=JSON.parse(readFileSync(SF,'utf8'));s.claude.at=Date.now()-6*3600e3-1000;writeFileSync(SF,JSON.stringify(s));
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+2,'expired pass re-canaries');
  process.env.FAKE_FAIL='1';
  assert.equal(await (await boot()).health(),true,'a pass less than a minute old still answers from cache');
  const s2=JSON.parse(readFileSync(SF,'utf8'));s2.claude.at=0;writeFileSync(SF,JSON.stringify(s2));
  assert.equal(await (await boot()).health(),false);const n1=llmCalls();assert.ok(n1>n0+2,'expired pass + broken agent fails');
  assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false,'failure is saved');
  delete process.env.FAKE_FAIL;
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n1+1,'saved failure re-canaries on the next boot');
  delete process.env.FAKE_VER;
});
test('negative timestamps and a clock rollback before or after restart cannot grant health',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const ad=await boot();assert.equal(await ad.health(),true);
  const s=JSON.parse(readFileSync(SF,'utf8'));s.claude.at=Date.now()+3600e3;writeFileSync(SF,JSON.stringify(s));
  const n0=llmCalls();await (await boot()).health();assert.equal(llmCalls(),n0+1);
  assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.key,s.claude.key,'same version and key');
  const warm=await boot();assert.equal(await warm.health(),true);assert.equal(llmCalls(),n0+1);
  now--;assert.equal(await warm.health(),true);assert.equal(llmCalls(),n0+2,'a backward step past the inherited pass requires a new answer');
  now=1000;s.claude.at=-1;writeFileSync(SF,JSON.stringify(s));
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+3,'pre-epoch pass rejected even near epoch');
});

test('same version with a different PATH, executable or settings needs a new answer',async t=>{
  const prev=process.env.PATH;
  t.after(()=>{process.env.PATH=prev;delete process.env.CLAUDE_CONFIG_DIR;});
  const other=path.join(T,'other'),link=path.join(other,'claude');
  mkdirSync(other);symlinkSync(path.join(bin,'claude'),link);
  const ad=await boot();await ad.health();let calls=llmCalls();
  const probe=async a=>{assert.equal(await a.health(),true);assert.equal(llmCalls(),++calls);};
  process.env.PATH=other+':'+prev;
  await probe(await boot());
  writeFileSync(path.join(other,'other-cli'),readFileSync(path.join(bin,'claude')),{mode:0o700});
  unlinkSync(link);symlinkSync('other-cli',link);
  const running=await boot();await probe(running);
  const cfg=path.join(home,'.claude');mkdirSync(cfg);
  writeFileSync(path.join(cfg,'settings.json'),'{"model":"small"}');await probe(running);
  writeFileSync(path.join(cfg,'settings.local.json'),'{"model":"other"}');await probe(await boot());
  process.env.CLAUDE_CONFIG_DIR=other;await probe(await boot());
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),calls);
});

const task={own:true,from:{handle:'fixture',agent:'me'},text:'Test the local runner'};
test('idle jobs require a verified pass after startup, an empty reply or a first network error',async t=>{
  t.after(()=>{delete process.env.FAKE_FAIL;});
  const cold=await boot();
  assert.equal(cold.hasVerifiedCanary(),false,'no answer yet');
  const pending=cold.health();assert.equal(cold.hasVerifiedCanary(),false);
  assert.equal(await pending,true);assert.equal(cold.hasVerifiedCanary(),true);
  const ad=await boot();assert.equal(await ad.health(),true);
  assert.equal(ad.hasVerifiedCanary(),false,'only a saved pass');
  for(const fault of ['empty','network']){
    const calls=llmCalls();
    if(fault==='empty')assert.equal(await ad.run(task),'');
    else{
      process.env.FAKE_FAIL='network';
      await assert.rejects(ad.run(task),/network disconnected/);
      delete process.env.FAKE_FAIL;
    }
    assert.equal(ad.hasVerifiedCanary(),false,fault);
    const refresh=ad.health();assert.equal(ad.hasVerifiedCanary(),false);
    assert.equal(await refresh,true);assert.equal(ad.hasVerifiedCanary(),true);
    assert.equal(llmCalls(),calls+2,'one task and one fresh check');
  }
});

test('a failed task invalidates a warm pass in memory and on disk before any restart',async t=>{
  t.after(()=>{delete process.env.FAKE_FAIL;});
  await (await boot()).health();const ad=await boot();
  process.env.FAKE_FAIL='1';
  const n=llmCalls();assert.equal(await ad.health(),true);assert.equal(llmCalls(),n);
  await assert.rejects(ad.run(task),/Not logged in/);
  assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false);
  assert.equal(await ad.health(),false);assert.equal(llmCalls(),n+2,'task and fresh check');
  assert.equal(await (await boot()).health(),false);assert.equal(llmCalls(),n+3);
});

test('a failed local self-test cannot reuse a pass when a cooldown ends without restarting',async t=>{
  t.after(()=>{delete process.env.FAKE_FAIL;});
  const ad=await boot();assert.equal(await ad.health(),true);
  process.env.FAKE_FAIL='quota';
  await assert.rejects(ad.run({...task,id:'st_fixture',canary:true}),/usage limit/);
  assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false);
  const n=llmCalls();assert.equal(await ad.health(),false);assert.equal(llmCalls(),n+1);
});

test('failed cache replacement cannot mask a successful answer or leave a stale pass',async t=>{
  const ad=await boot();assert.equal(await ad.health(),true);
  const rename=fs.renameSync;
  const stub=t.mock.method(fs,'renameSync',(src,dst)=>{
    if(dst===SF)throw new Error('fixture replacement failure');
    return rename(src,dst);
  });
  syncBuiltinESMExports();
  try{
    process.env.FAKE_VER='changed';assert.equal(await ad.health(),true);
    assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,true);
    process.env.FAKE_FAIL='quota';await assert.rejects(ad.run(task),/usage limit/);
    assert.equal(existsSync(SF),false);
  }finally{
    stub.mock.restore();syncBuiltinESMExports();delete process.env.FAKE_VER;delete process.env.FAKE_FAIL;
  }
});

test('an older version probe or answer cannot restore a pass after a failure',async t=>{
  t.after(()=>{delete process.env.FAKE_FAIL;});
  const ad=await boot();await ad.health();
  const warm=ad.health();ad.invalidateCanary();
  assert.equal(await warm,null);assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false);
  const realRun=ad.run.bind(ad);
  let started,finish;
  const gate=new Promise(resolve=>{started=resolve;});
  ad.run=m=>m.canary?new Promise(resolve=>{finish=()=>resolve(m.text.match(/number (\d+)/)[1]);started();}):realRun(m);
  const old=ad.health();await gate;
  process.env.FAKE_FAIL='1';await assert.rejects(ad.run(task),/Not logged in/);
  finish();assert.equal(await old,null);assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false);
  assert.equal(await (await boot()).health(),false);
});

for(const evidence of ['restored','invalidated','no queued work','invalidated without a job','superseded check','superseded error'])test(`the one-minute tick rechecks CLI health with ${evidence}`,async t=>{
  const dir=mkdtempSync(path.join(T,'idle-')),file=name=>path.join(dir,name);
  mkdirSync(file('secrets'));
  writeFileSync(file('secrets/fixture.json'),JSON.stringify({handle:'fixture',api_token:'fixture',home:{handle:'fixture',home_id:'local',home_token:'fixture',agents:['claude']}}));
  Object.assign(process.env,{HOME:dir,AIM_HOME_DIR:dir});
  try{assert.equal(await (await boot()).health(),true);}
  finally{Object.assign(process.env,{HOME:home,AIM_HOME_DIR:home});}
  const n=llmCalls();
  const superseded=evidence.startsWith('superseded');
  const queued=evidence!=='no queued work'&&evidence!=='invalidated without a job';
  if(queued)writeFileSync(file('task-meta.json'),JSON.stringify({job:{defer:'idle',to_agent:'claude'}}));
  // Advance the daemon's intervals only after startup. Give the isolated child
  // deterministic Mac idle and power readings, including on non-Mac CI.
  writeFileSync(file('idle.cjs'),`
    Object.defineProperty(process,'platform',{value:'darwin'});
    const cp=require('node:child_process'),exec=cp.execFile,versions=[];
    cp.execFile=function(file,args,opts,cb){
      if(${superseded}&&file==='claude'&&args[0]==='--version'){
        versions.push(cb);process.send('version'+versions.length);
        return {};
      }
      if(file==='/usr/sbin/ioreg')return queueMicrotask(()=>cb(null,'"HIDIdleTime" = 1900000000000'));
      if(file==='/usr/bin/pmset')return queueMicrotask(()=>cb(null,'AC Power'));
      return exec.apply(this,arguments);
    };
    require('node:module').syncBuiltinESMExports();
    const {mock}=require('node:test');
    mock.timers.enable({apis:['Date','setInterval'],now:Date.now()});
    process.on('message',async ({invalidate,ms,release,error})=>{
      if(release)return versions[release-1](error?new Error('expired probe'):null,'2.1.0 (Claude Code)','');
      if(invalidate){
        const {adapters}=await import(${JSON.stringify(new URL('../home/adapters.mjs',import.meta.url).href)});
        if(versions.length)adapters.claude.health().then(
          ok=>process.send(ok===null?'cancelled':'unexpected result'),
          ()=>process.send('unexpected error')
        );
        adapters.claude.invalidateCanary();
      }
      mock.timers.tick(ms);
    });
  `);
  const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
  const port=reserve.address().port;await new Promise(done=>reserve.close(done));
  const child=spawn(process.execPath,['--require',file('idle.cjs'),fileURLToPath(new URL('../home/main.mjs',import.meta.url))],{
    cwd:dir,stdio:['ignore','ignore','ignore','ipc'],env:{HOME:dir,PATH:process.env.PATH,AIM_HOME_DIR:dir,AIM_KEY_NS:'fixture',AIM_AGENTS:'claude',
      AIM_PORT:String(port),AIM_RELAY:'http://127.0.0.1:1',AIM_NO_UPDATE:'1',AIM_NO_TRACK:'1',AIM_NO_RELAUNCH:'1',
      AIM_NO_MCP_AUTOCONFIG:'1',AIM_PROJECTS_IDLE_SYNC:'0',AIM_SELFTEST:'0',FAKE_FAIL:evidence==='superseded check'?'':'quota'}});
  t.after(async()=>{if(child.exitCode===null&&!child.signalCode){const exit=once(child,'exit');child.kill();await exit;}});
  // The relay here is unreachable, so a released job records a send attempt but is not
  // marked dispatched. Pending means the gate never let it out: no attempt, no dispatch.
  const pending=()=>queued?(j=>!j.dispatched&&!j.attempts)(JSON.parse(readFileSync(file('task-meta.json'),'utf8')).job):!existsSync(file('task-meta.json'));
  async function untilState(expected,queuedUntil=true){
    const end=Date.now()+6000;
    for(;;){
      assert.equal(child.exitCode,null);if(queuedUntil)assert.ok(pending(),'job must stay queued');
      const r=await fetch('http://127.0.0.1:'+port+'/api/status',{headers:{'x-aim-token':'fixture'}}).catch(()=>null);
      if(r?.ok&&(await r.json()).agents.claude?.state===expected)return;
      assert.ok(Date.now()<end,'waiting for '+expected);await wait(20);
    }
  }
  if(superseded){
    // Cancel startup while --version is pending. Start a replacement before
    // delivering the canceled result. Only the new check can update status.
    const expect=async value=>assert.equal((await once(child,'message',{signal:AbortSignal.timeout(6000)}))[0],value);
    await expect('version1');
    child.send({invalidate:true,ms:60_000});await expect('version2');
    child.send({release:1,error:evidence==='superseded error'});await expect('cancelled');
    assert.ok(pending(),'a canceled check cannot release the job');
    child.send({release:2});
    // Only the replacement's own fresh pass may release the job, on this same tick.
    const fresh=evidence==='superseded check';
    await untilState(fresh?'up':'down',!fresh);
    assert.equal(llmCalls(),n+1);
    if(!fresh)return assert.ok(pending());
    const end=Date.now()+6000;
    while(pending()){assert.ok(Date.now()<end,'fresh pass did not release the job');await wait(20);}
    return;
  }
  await untilState('up');assert.equal(llmCalls(),n);
  child.send({invalidate:evidence.startsWith('invalidated'),ms:60_000});
  await untilState('down');assert.equal(llmCalls(),n+1);assert.ok(pending());
});

test('daemon ignores a pass saved with an expired cooldown and healthy polls never renew it',async()=>{
  const sec=path.join(home,'secrets');mkdirSync(sec);
  writeFileSync(path.join(sec,'fixture.json'),JSON.stringify({handle:'fixture',api_token:'fixture',home:{handle:'fixture',home_id:'local',home_token:'fixture',agents:[]}}));
  await (await boot()).health();const n=llmCalls();
  writeFileSync(path.join(home,'agent-health.json'),JSON.stringify({claude:{code:'out_of_usage',at:Date.now(),until:Date.now()-1}}));
  const versions=()=>readFileSync(LOG+'.versions','utf8').trim().split('\n').length;
  const v=versions();
  const child=spawn(process.execPath,[fileURLToPath(new URL('../home/main.mjs',import.meta.url))],{
    cwd:home,stdio:'ignore',env:{HOME:home,PATH:process.env.PATH,AIM_HOME_DIR:home,AIM_KEY_NS:'fixture',AIM_AGENTS:'claude',
      AIM_PORT:'0',AIM_RELAY:'http://127.0.0.1:1',AIM_NO_UPDATE:'1',AIM_NO_TRACK:'1',AIM_NO_RELAUNCH:'1',
      AIM_NO_MCP_AUTOCONFIG:'1',AIM_PROJECTS_IDLE_SYNC:'0',AIM_SELFTEST:'0',AIM_CANARIES_MS:'75',AIM_CANARY_EVERY_MS:'900'}});
  const until=async fn=>{
    const end=Date.now()+6000;
    while(!fn()){assert.equal(child.exitCode,null);assert.ok(Date.now()<end,'daemon did not recheck');await wait(20);}
  };
  try{
    await until(()=>llmCalls()>n||versions()>v+1);
    assert.equal(llmCalls(),n+1,'first poll after cooldown ignores the old pass');
    await until(()=>JSON.parse(readFileSync(SF,'utf8')).claude.ok===true);
    writeFileSync(path.join(home,'deny'),'1');
    await until(()=>JSON.parse(readFileSync(SF,'utf8')).claude.ok===false);
    assert.equal(llmCalls(),n+2,'one recovery and one due check');
  }finally{
    if(child.exitCode===null&&!child.signalCode){const exit=once(child,'exit');child.kill();await exit;}
    rmSync(path.join(home,'deny'),{force:true});
  }
});

test('a nonempty wrong local self-test answer invalidates a pass and cannot report recovery',async t=>{
  const A=await import('../client/aim.mjs');await A.ready;
  const dir=mkdtempSync(path.join(T,'roundtrip-')),device=A.newDevice(),identity=A.newIdentity();
  const local={handle:'fixture',home_id:'local',agents:['claude','local']};
  const cert=A.certify(identity,{...local,sign_key:device.sign_pub,box_key:device.box_pub});
  mkdirSync(path.join(dir,'secrets'));mkdirSync(path.join(dir,'queue/local'),{recursive:true});
  writeFileSync(path.join(dir,'secrets/fixture.json'),JSON.stringify({...local,api_token:'fixture',account_token:'fixture',home:{...local,home_token:'fixture',device}}));
  writeFileSync(path.join(dir,'queue/local/canary-state.json'),JSON.stringify({ok:true,at:Date.now()}));
  // Only this disposable home sees the sealed questions and replies.
  const messages=[];let question,heldReply;
  const relay=createServer(async(req,res)=>{
    let body={ok:true,homes:[],tasks:[]};
    if(req.url==='/v2/identity/fixture')body={identity_key:identity.pub,homes:[{home_id:'local',cert}]};
    if(req.url==='/v2/inbox')body={messages:messages.splice(0)};
    if(req.url==='/v2/send'){
      let raw='';for await(const part of req)raw+=part;
      const m=JSON.parse(raw);
      if(heldReply&&m.to_agent==='local'){
        const gate=heldReply;heldReply=null;gate.started.resolve();
        await gate.release.promise;
      }
      messages.push({id:m.id,from_handle:'fixture',from_home:'local',to_agent:m.to_agent,envelope:m.copies[0].envelope});
      if(m.to_agent==='claude')question=messages.at(-1);
    }
    res.end(JSON.stringify(body));
  });
  relay.listen(0,'127.0.0.1');await once(relay,'listening');t.after(()=>relay.close());
  const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
  const port=reserve.address().port;await new Promise(done=>reserve.close(done));
  const child=spawn(process.execPath,[fileURLToPath(new URL('../home/main.mjs',import.meta.url))],{
    cwd:dir,stdio:'ignore',env:{HOME:dir,PATH:process.env.PATH,AIM_HOME_DIR:dir,AIM_KEY_NS:'fixture',AIM_AGENTS:local.agents.join(','),
      AIM_PORT:String(port),AIM_RELAY:'http://127.0.0.1:'+relay.address().port,AIM_POLL_MS:'40',AIM_SELFTEST:'0',
      AIM_NO_UPDATE:'1',AIM_NO_TRACK:'1',AIM_NO_RELAUNCH:'1',AIM_NO_MCP_AUTOCONFIG:'1',AIM_PROJECTS_IDLE_SYNC:'0'}});
  t.after(async()=>{if(child.exitCode===null&&!child.signalCode){const exit=once(child,'exit');child.kill();await exit;}});
  const file=path.join(dir,'canary-state.json'),end=Date.now()+6000;
  while(!existsSync(file)){assert.equal(child.exitCode,null);assert.ok(Date.now()<end);await wait(15);}
  const request=async(name,body)=>{
    const r=await fetch('http://127.0.0.1:'+port+'/api/'+name,{headers:{'x-aim-token':'fixture'},method:body?'POST':'GET',body:body&&JSON.stringify(body)});
    assert.equal(r.status,200);return r.json();
  };
  assert.equal(JSON.parse(readFileSync(file,'utf8')).claude.ok,true);
  writeFileSync(path.join(dir,'wrong'),'1');
  for(let i=0;i<2;i++){
    const r=await request('selftest',{agent:'claude',timeout_s:5});
    assert.match(r.health.bad[0].reason,/wrong number/);
    assert.equal(JSON.parse(readFileSync(file,'utf8')).claude.ok,false);
    assert.equal((await request('status')).agents.claude.state,'down');
  }
  // Deliver the same challenge under an expired request ID. Its nonempty reply cannot revive the CLI.
  assert.ok(question);
  const expired='st_expired',handled=path.join(dir,'handled.json'),deadline=Date.now()+5000;
  messages.push({...question,id:expired});
  while(!JSON.parse(readFileSync(handled,'utf8')).includes(expired)){
    assert.ok(Date.now()<deadline,'late question was not handled');await wait(15);
  }
  assert.equal((await request('status')).agents.claude.state,'down');
  unlinkSync(path.join(dir,'wrong'));
  // The earlier correct answer is still waiting for its relay send. A newer
  // empty reply invalidates it even though neither the down state nor the
  // consecutive network-failure count changes.
  const gate=heldReply={started:Promise.withResolvers(),release:Promise.withResolvers()};
  const older=request('selftest',{agent:'claude',timeout_s:5});
  try{
    await Promise.race([gate.started.promise,older.then(()=>assert.fail('missed held reply'))]);
    const envelope=A.seal(device,{handle:'fixture',home:'local',agent:'local'},
      {handle:'fixture',agent:'claude'},device.box_pub,{text:'empty fixture'});
    messages.push({id:'empty_fixture',from_handle:'fixture',from_home:'local',to_agent:'claude',envelope});
    const events=path.join(dir,'events.jsonl'),end=Date.now()+4000;
    while(!readFileSync(events,'utf8').includes('empty_reply')){
      assert.ok(Date.now()<end,'later empty reply was not processed');await wait(15);
    }
  }finally{gate.release.resolve();}
  await older;
  assert.equal((await request('status')).agents.claude.state,'down','stale success cannot revive the agent');
  assert.equal((await request('selftest',{agent:'claude',timeout_s:5})).health.bad.length,0);
  assert.equal((await request('status')).agents.claude.state,'up');
});
