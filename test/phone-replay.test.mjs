// node --test test/phone-replay.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import {phoneChannel, seal, open, withPhoneTimeout} from '../home/phone.mjs';
import {Home} from '../client/home.mjs';

function fixture(t, handle = async () => {}, {held=()=>[], failLoad=false, getRun=null}={}) {
  const key = Buffer.alloc(32, 4).toString('base64url');
  let saved = {chan:'old', k:key, after:0};
  if (held().length) saved.cred={id:'fixture',pub:'fixture'};
  const rows = [], received = [], reads = [], errors = [], writes = [], overflows = [];
  const rejected = [];
  let socket;
  const home = {
    st: {home_token:'local'},
    async api(path, body) {
      if (path.startsWith('/v2/chan/create')) await home.onCreate?.();
      if (path.startsWith('/v2/chan/delete')) await home.onDelete?.();
      if (path.startsWith('/v2/chan/put')) await home.onPut?.(body);
      if (!path.startsWith('/v2/chan/get')) return {ok:true};
      const cursor = Number(new URL(path, 'https://local.invalid').searchParams.get('after'));
      const msgs = rows.filter(r => r.seq > cursor).slice(0, 50);
      reads.push(cursor);
      await home.onRead?.(reads.length);
      return {msgs};
    }
  };
  const store = {
    get:()=>{
      if (failLoad) {failLoad=false;throw Error('temporary store failure')}
      return structuredClone(saved);
    },
    set:value=>{saved=structuredClone(value);writes.push(value.after)},
    del:()=>{saved=null}
  };
  const channel = phoneChannel({
    relay:'https://local.invalid', every:60000, held, getHome:()=>home, getRun,
    store,
    connectWs:()=>socket={close(){}},
    onCommand:async ({req_id}, reply) => {await handle(req_id, reply); received.push(req_id)},
    log:event=>{
      if (event.outcome==='phone_poll_error') errors.push(event);
      if (event.outcome==='phone_frame_overflow') overflows.push(event);
      if (event.outcome==='phone_rejected') rejected.push(event.reason);
    }
  });
  t.after(()=>channel.stop());
  async function append(id, seq=id, type='cmd.fixture', run_id) {
    const row = {seq, blob:await seal(saved.k, {type,req_id:id,run_id})};
    rows.push(row);
    return row;
  }
  const frame = row => socket.onmessage({data:JSON.stringify({type:'msg', ...row})});
  function restart(){
    channel.stop();
    const next=phoneChannel({
      relay:'https://local.invalid',store,held:()=>[],every:60000,getHome:()=>home,
      onCommand:o=>received.push(o.req_id)
    });
    t.after(()=>next.stop());
    return next;
  }
  return {home, channel, rows, received, reads, errors, writes, overflows, rejected, store, append, frame, restart,
    get socket(){return socket}, get saved(){return saved}};
}

test('restart after an interrupted dispatch retries only the unfinished action',async t=>{
  const f=fixture(t,async id=>{if(id===50)throw Error('interrupted before dispatch')});
  for(let i=1;i<=75;i++)await f.append(i,2*i,'cmd.dispatch');
  await f.channel.tick();
  assert.equal(f.saved.after,98);
  assert.equal(f.errors.length,1);
  const next=f.restart();
  await next.tick();
  assert.deepEqual(f.reads,[0,98]);
  assert.deepEqual(f.received,Array.from({length:75},(_,i)=>i+1));
  assert.equal(f.saved.after,150);
});

test('identical ciphertext under a new sequence advances replay without executing twice',async t=>{
  const f=fixture(t);
  const first=await f.append('one',2,'cmd.dispatch');
  f.rows.push({...first,seq:12});
  await f.append('one',17,'cmd.dispatch'); // same request ID, newly sealed command
  await f.append('two',25,'cmd.cancel');
  await f.channel.tick();
  assert.deepEqual(f.received,['one','one','two']);
  assert.equal(f.saved.after,25);
  assert.equal(f.reads.length,1);
  assert.deepEqual(f.writes,[2,17,25]);
});

test('a second durable copy after a socket-only action cannot consume a different row',async t=>{
  const f=fixture(t);
  const first=await f.append('one',7,'cmd.dispatch');
  f.rows.pop();
  await f.frame(first);
  assert.equal(f.saved.after,0);
  await f.append('two',7,'cmd.dispatch');
  f.rows.push({...first,seq:9},{...first,seq:11});
  await f.frame(f.rows.at(-1));
  assert.deepEqual(f.received,['one','two']);
  assert.equal(f.saved.after,11);
});

test('a failed handler can retry, then a second copy is skipped even after a failed save',async t=>{
  let fail=true;
  const f=fixture(t,async()=>{if(fail)throw Error('not accepted')});
  const first=await f.append('one',3,'cmd.dispatch');
  f.rows.push({...first,seq:20});
  await f.channel.tick();
  assert.equal(f.saved.after,0);
  assert.deepEqual(f.received,[]);
  fail=false;
  const save=f.store.set;
  f.store.set=()=>{throw Error('store offline')};
  await f.channel.tick();
  assert.equal(f.saved.after,0);
  assert.deepEqual(f.received,['one']);
  f.store.set=save;
  await f.channel.tick();
  assert.deepEqual(f.received,['one']);
  assert.equal(f.saved.after,20);
});

test('the most recent 16 action digests survive restart with no extra writes',async t=>{
  const f=fixture(t);
  for(let i=1;i<=17;i++)await f.append(i,i,'cmd.dispatch');
  const originalBytes=JSON.stringify(f.saved).length;
  await f.channel.tick();
  assert.equal(f.writes.length,17);
  assert.equal(f.saved.actionDigests.length,16);
  assert.ok(JSON.stringify(f.saved).length-originalBytes<800);
  const next=f.restart();
  f.rows.push({...f.rows[1],seq:23},{...f.rows[16],seq:45});
  await next.tick();
  assert.deepEqual(f.received,Array.from({length:17},(_,i)=>i+1));
  assert.equal(f.saved.after,45);
});

test('live history works beyond the restart window and clears with a new pairing',async t=>{
  const f=fixture(t);
  for(let i=1;i<=51;i++)await f.append(i,i,'cmd.steer');
  const first=f.rows[0];
  f.rows.push({...first,seq:57});
  await f.channel.tick();
  assert.equal(f.received.length,51);
  assert.equal(f.saved.after,57);
  await f.channel.enroll();
  assert.equal(f.saved.actionDigests,undefined);
  assert.equal(f.saved.after,0);
  f.rows.length=0;
  f.rows.push(first); // the new key must reject it, not find it in old history
  await f.frame(await f.append(1,2,'cmd.steer'));
  assert.deepEqual(f.rejected,['undecryptable']);
  assert.equal(f.received.length,52);
});

test('a held reply does not mark the action complete or advance the saved cursor',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const f=fixture(t,async (id,reply)=>reply({type:'run.ack',req_id:id}));
  f.home.onPut=()=>{started.resolve();return release.promise};
  await f.append(1,1,'cmd.dispatch');
  const tick=f.channel.tick();
  await started.promise;
  assert.equal(f.saved.after,0);
  assert.equal(f.saved.actionDigests,undefined);
  release.resolve();
  await tick;
  assert.deepEqual(f.writes,[1]);
  assert.equal(f.saved.actionDigests.length,1);
});

test('late Go completion waits for a cursor write and cannot enter a replacement pairing',async t=>{
  for (const replace of [false,true]){
    const release=Promise.withResolvers();
    t.after(()=>release.resolve());
    const f=fixture(t,async id=>{if(id==='go')await release.promise});
    const go=await f.append('go',1,'cmd.go');
    await f.channel.tick();
    assert.equal(f.saved.actionDigests,undefined);
    if(replace){await f.channel.enroll();f.rows.length=0}
    release.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    await f.channel.tick();
    assert.deepEqual(f.writes,replace?[1,0]:[1]);
    await f.append('read',2,'cmd.snapshot');
    await f.channel.tick();
    if(replace)assert.equal(f.saved.actionDigests,undefined);
    else {
      assert.equal(f.saved.actionDigests.length,1);
      f.rows.push({...go,seq:3});
      await f.channel.tick();
      assert.deepEqual(f.received,['go','read']);
    }
  }
});

test('a retry can request the same read-only response or repeat a rejected command',async t=>{
  const f=fixture(t,async (id,respond)=>{if(id==='declined')await respond({type:'cmd.error'})});
  for(const [id,type] of [['snapshot','cmd.snapshot'],['preview','cmd.request_preview'],['declined','cmd.apply']]){
    const row=await f.append(id,f.rows.length+1,type);
    f.rows.push({...row,seq:row.seq+1});
  }
  await f.channel.tick();
  assert.deepEqual(f.received,['snapshot','snapshot','preview','preview','declined','declined']);
  assert.equal(f.saved.actionDigests,undefined);
  assert.equal(f.saved.after,6);
});

for (const [command,response] of [['cmd.apply','run.applied'],['cmd.realtime_token','realtime.token']]) {
  test(command+' retries an explicit failure and remembers the succeeding attempt',async t=>{
    let attempts=0;
    const f=fixture(t,async (id,reply)=>reply({type:response,ok:++attempts>1,req_id:id}));
    const first=await f.append('retry',1,command,'a');
    for(let seq=1;seq<=3;seq++){
      if(seq>1)f.rows.push({...first,seq});
      await f.channel.tick();
      // Wait for the reply even when minting a token runs in the background.
      const deadline=Date.now()+1000;
      while(f.received.length<attempts&&Date.now()<deadline)await new Promise(resolve=>setImmediate(resolve));
      assert.equal(attempts,Math.min(2,seq));
      assert.equal(f.received.length,attempts);
      assert.equal(f.saved.after,seq);
    }
  });
}

for (const command of ['cmd.go','cmd.realtime_token']) {
  test(command+' will not run an identical sealed request twice during a slow reply',async t=>{
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    t.after(()=>gate.resolve());
    const accepted=[];
    const f=fixture(t,async (id,reply)=>{
      accepted.push(id);
      if(id==='slow')await reply({type:'run.status',req_id:id,ok:true});
    });
    f.home.onPut=()=>{started.resolve();return gate.promise};
    const first=await f.append('slow',1,command,'a');
    f.rows.push({...first,seq:2});
    await f.append('cancel',3,'cmd.cancel','a');
    await f.channel.tick();await started.promise;
    assert.deepEqual(accepted,['slow','cancel']);
    assert.deepEqual(f.received,['cancel']);
    gate.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.received,['cancel','slow']);
  });
}

test('a failed action checkpoint pauses replay and is retried without repeating the action',async t=>{
  const f=fixture(t);
  for(let i=1;i<=3;i++)await f.append(i,i,'cmd.dispatch');
  const set=f.store.set;
  f.store.set=()=>{throw Error('store unavailable')};
  await f.channel.tick();
  await f.channel.tick();
  assert.equal(f.saved.after,0);
  assert.deepEqual(f.received,[1]);
  assert.equal(f.errors.length,2);
  f.store.set=set;
  await f.channel.tick();
  assert.deepEqual(f.writes,[1,2,3]);
  assert.deepEqual(f.received,[1,2,3]);
});

test('read-only snapshots and previews keep one store write per page',async t=>{
  const f=fixture(t);
  for(let i=1;i<=75;i++)await f.append(i,i,i%2?'cmd.snapshot':'cmd.request_preview');
  await f.channel.tick();
  assert.deepEqual(f.writes,[50,75]);
  assert.equal(f.received.length,75);
});

test('a matching notification covered in flight does not cause another GET',async t=>{
  const f=fixture(t);
  const row=await f.append(1);
  let live;
  f.home.onRead=page=>{if(page===1)live=f.frame(row)};
  await f.channel.tick();
  await live;
  assert.deepEqual(f.reads,[0]);
  assert.deepEqual(f.received,[1]);
});

test('a reconnect still catches up when a matching notification coalesces with it',async t=>{
  const f=fixture(t);
  const first=await f.append(1);
  let live;
  f.home.onRead=async page=>{
    if(page!==1)return;
    live=f.frame(first);
    await f.append(2);
    f.socket.onopen();
  };
  await f.channel.tick();
  await live;
  assert.deepEqual(f.reads,[0,1]);
  assert.deepEqual(f.received,[1,2]);
});

test('a failed read with a full hour of broadcasts retains direct frames without moving the cursor',async t=>{
  const f=fixture(t);
  for(let i=1;i<=1200;i++)await f.append(i);
  await f.append('numbered',1201);
  await f.append('direct',0);
  const direct=f.rows.splice(1200);
  f.home.onRead=()=>{throw Error('offline')};
  await Promise.all([...f.rows,...direct].map(f.frame));
  assert.deepEqual(f.received,[]);
  assert.equal(f.saved.after,0);
  f.home.onRead=null;
  await f.channel.tick();
  assert.deepEqual(f.received,[...f.rows.map(row=>row.seq),'numbered','direct']);
  assert.equal(f.overflows.length,0);
  assert.equal(f.saved.after,1200);
});

for (const n of [1, 50, 75, 500]) {
  test('live command during a held replay snapshot of '+n+' rows stays in order', async t => {
    const f = fixture(t);
    for (let id=1; id<=n; id++) await f.append(id);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    f.home.onRead = page => {
      if (page === 1) {started.resolve(); return release.promise}
    };
    const poll = f.channel.tick();
    await started.promise;
    const live = f.frame(await f.append(n+1));
    f.socket.onclose();
    await new Promise(resolve => setImmediate(resolve));
    const before = f.saved.after;
    release.resolve();
    await Promise.all([poll, live]);
    assert.equal(before, 0);
    assert.deepEqual(f.received, Array.from({length:n+1}, (_,i)=>i+1));
    assert.equal(f.saved.after, n+1);
    await f.channel.tick();
    assert.equal(f.received.length, n+1);
  });
}

test('a missed broadcast and sparse sequence IDs require ordered catch-up', async t => {
  const f = fixture(t);
  const first = await f.append(1, 17);
  const second = await f.append(2, 42);
  await f.frame(second);
  await f.frame(first);
  await f.frame(second);
  assert.deepEqual(f.received, [1,2]);
  assert.equal(f.saved.after, 42);
});

test('a slow command finishes before the next live command starts or commits', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  const f = fixture(t, async id=>{
    calls.push(id);
    if (id===1) {started.resolve(); await release.promise}
  });
  const first = f.frame(await f.append(1));
  await started.promise;
  const second = f.frame(await f.append(2));
  await new Promise(resolve=>setTimeout(resolve, 40));
  const during = [f.saved.after, ...calls];
  release.resolve();
  await Promise.all([first,second]);
  assert.deepEqual(during,[0,1]);
  assert.deepEqual(f.received,[1,2]);
  assert.equal(f.saved.after,2);
});

test('second page failure leaves a resumable cursor and no duplicate dispatch', async t => {
  const f = fixture(t);
  for (let i=1;i<=75;i++) await f.append(i);
  f.home.onRead = page=>{if(page===2)throw Error('offline')};
  await f.channel.tick();
  assert.equal(f.errors.length,1);
  assert.equal(f.saved.after,50);
  await f.channel.tick();
  assert.deepEqual(f.reads,[0,50,50]);
  assert.deepEqual(f.received,Array.from({length:75},(_,i)=>i+1));
});

test('an old broadcast cannot replay after more than 500 later commands', async t=>{
  const f=fixture(t);
  for (let i=1;i<=502;i++) await f.append(i);
  await f.channel.tick();
  await f.frame(f.rows[0]);
  assert.equal(f.received.length,502);
  assert.equal(f.saved.after,502);
});

test('a replay response and socket from an old enrollment cannot advance the new one', async t=>{
  const f=fixture(t);
  const old=f.socket, row=await f.append(1,99);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  f.home.onRead=()=>{started.resolve();return release.promise};
  const poll=f.channel.tick();
  await started.promise;
  await f.channel.enroll();
  f.rows.length=0;
  release.resolve();
  await poll;
  await old.onmessage({data:JSON.stringify(row)});
  assert.equal(f.saved.after,0);
  assert.deepEqual(f.received,[]);
});

for (const seq of [1, 42]) {
  test('a direct frame cannot consume a different durable command at sequence '+seq, async t=>{
    const f=fixture(t);
    await f.append('direct',seq);
    const frame=f.rows.pop();
    await f.frame(frame);
    const prior=f.saved.after;
    await f.append('durable',seq);
    await f.channel.tick();
    assert.equal(prior,0);
    assert.deepEqual(f.received,['direct','durable']);
    assert.equal(f.saved.after,seq);
  });
}

test('a late delete response cannot erase a replacement enrollment', async t=>{
  const f=fixture(t);
  const deletion=Promise.withResolvers();
  f.home.onDelete=()=>deletion.promise;
  const revoke=f.channel.revoke();
  await f.channel.enroll();
  const next=f.saved.chan;
  deletion.resolve();
  await revoke;
  assert.equal(f.saved?.chan,next);
});

test('two concurrent enrollment requests share one replacement pairing and socket',async t=>{
  const f=fixture(t);
  const deletion=Promise.withResolvers();
  let creates=0;
  f.home.onCreate=()=>{creates++};
  f.home.onDelete=()=>deletion.promise;
  const first=f.channel.enroll();
  const second=f.channel.enroll();
  deletion.resolve();
  const [a,b]=await Promise.all([first,second]);
  assert.equal(a,b);
  assert.equal(creates,1);
  await f.frame(await f.append(1));
  assert.deepEqual(f.received,[1]);
});

test('revoking while a pairing is being created prevents a late setup from restoring it',async t=>{
  const f=fixture(t);
  const creation=Promise.withResolvers(),start=Promise.withResolvers();
  f.home.onCreate=()=>{start.resolve();return creation.promise};
  const setup=f.channel.enroll();
  await start.promise;
  await f.channel.revoke();
  creation.resolve();
  await assert.rejects(setup,/cancelled/);
  assert.equal(f.saved,null);
  assert.equal(f.channel.state(),null);
});

test('a stuck replay from the previous pairing does not block a new one', {timeout:5000}, async t=>{
  const f=fixture(t);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  t.after(()=>release.resolve());
  f.home.onRead=()=>{started.resolve(); return release.promise};
  const old=f.channel.tick();
  await started.promise;
  await f.channel.enroll();
  f.home.onRead=null;
  await f.append(1);
  await f.channel.tick();
  assert.deepEqual(f.received,[1]);
  release.resolve();
  await old;
  assert.equal(f.saved.after,1);
});

test('a failed JSON body is not an empty page permitting a live command to overtake it', async t=>{
  const f=fixture(t);
  await f.append(1);
  const live=await f.append(2);
  const home=new Home({relay:'https://local.invalid',fetchImpl:async () => ({
    ok:true, json:async()=>{throw Error('connection dropped during body')}
  })});
  const original=f.home.api;
  f.home.api=home.api.bind(home);
  await f.frame(live);
  assert.deepEqual(f.received,[]);
  assert.equal(f.errors.length,1);
  f.home.api=original;
  await f.channel.tick();
  assert.deepEqual(f.received,[1,2]);
});

test('a direct frame survives a failed read and a different durable row with the same sequence', async t=>{
  const f=fixture(t);
  await f.append('durable',1);
  const direct=await f.append('direct',1);
  f.rows.pop();
  f.home.onRead=()=>{throw Error('offline')};
  await f.frame(direct);
  assert.deepEqual(f.received,[]);
  f.home.onRead=null;
  await f.channel.tick();
  assert.deepEqual(f.received,['durable','direct']);
  await f.frame(direct);
  await f.frame(f.rows[0]);
  assert.deepEqual(f.received,['durable','direct']);
});

test('a distinct direct message can arrive after a replay row with the same sequence',async t=>{
  const f=fixture(t);
  const row=await f.append('durable',1);
  await f.channel.tick();
  const direct=await f.append('direct',1);
  f.rows.pop();
  await f.frame(direct);
  await f.frame(row);
  assert.deepEqual(f.received,['durable','direct']);
});

test('a disconnected burst is coalesced and retried in order',async t=>{
  const f=fixture(t);
  for (let id=1;id<=100;id++) await f.append(id);
  f.home.onRead=()=>{throw Error('offline')};
  await Promise.all(f.rows.map(f.frame));
  assert.equal(f.reads.length,1);
  assert.deepEqual(f.received,[]);
  f.home.onRead=null;
  await f.channel.tick();
  assert.deepEqual(f.received,Array.from({length:100},(_,i)=>i+1));
  assert.equal(f.saved.after,100);
});

test('a running cmd.go can be cancelled before it completes', {timeout:5000}, async t=>{
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const accepted=[];
  const f=fixture(t,async id=>{
    accepted.push(id);
    if (id==='go'){started.resolve();await release.promise}
  });
  const go=f.frame(await f.append('go',1,'cmd.go'));
  await started.promise;
  await f.frame(await f.append('cancel',2,'cmd.cancel'));
  assert.deepEqual(accepted,['go','cancel']);
  assert.deepEqual(f.received,['cancel']);
  release.resolve();
  await go;
  assert.equal(f.saved.after,2);
});

for (const status of ['RUNNING','REVIEWING']) test('while '+status+' only a second Go and premature Apply on the same run are refused',async t=>{
  const f=fixture(t,undefined,{getRun:id=>id==='a'?{status}:null});
  const replies=[];
  f.home.onPut=async body=>replies.push(await open(f.saved.k,body.blob));
  await f.append('duplicate',1,'cmd.go','a');
  await f.append('early',2,'cmd.apply','a');
  await f.append('other',3,'cmd.go','b');
  await f.append('steer',4,'cmd.steer','a');
  await f.append('cancel',5,'cmd.cancel','a');
  await f.channel.tick();
  assert.deepEqual(f.received,['other','steer','cancel']);
  assert.deepEqual(replies.map(x=>[x.req_id,x.type]),[['duplicate','cmd.error'],['early','cmd.error']]);
  assert.equal(f.saved.after,5);
});

test('a pending token request does not block cancellation', {timeout:5000}, async t=>{
  const release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const f=fixture(t,async id=>{
    if(id==='token')await release.promise;
  });
  await f.append('token',1,'cmd.realtime_token');
  await f.append('cancel',2,'cmd.cancel');
  await f.channel.tick();
  assert.deepEqual(f.received,['cancel']);
  assert.equal(f.saved.after,2);
});

test('an asynchronous reply cannot reach a new phone pairing',async t=>{
  let reply;
  const f=fixture(t,async (id,send)=>{reply=send});
  await f.frame(await f.append('go',1,'cmd.go'));
  await f.channel.enroll();
  assert.equal(await reply({type:'run.status'}),false);
});

test('a sequence-zero broadcast and its durable copy dispatch exactly once',async t=>{
  const f=fixture(t);
  const row=await f.append(1);
  await f.frame({...row,seq:0});
  await f.frame({...row,seq:0});
  const next=await f.append(2);
  f.rows.pop();
  await f.frame({...next,seq:0});
  f.rows.push(next);
  await f.channel.tick();
  assert.deepEqual(f.received,[1,2]);
  assert.equal(f.saved.after,2);
});

test('a delayed outbound approval does not hold the inbound reader', {timeout:5000}, async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const f=fixture(t,undefined,{held:()=>[{id:'test'}]});
  f.home.onPut=()=>{started.resolve();return release.promise};
  const tick=f.channel.tick();
  await started.promise;
  await f.frame(await f.append(1));
  assert.deepEqual(f.received,[1]);
  release.resolve();
  await tick;
});

test('a successful pairing after an initial store failure keeps its live socket',async t=>{
  const f=fixture(t,undefined,{failLoad:true});
  await f.channel.enroll();
  await f.channel.tick();
  await f.frame(await f.append(1));
  assert.deepEqual(f.received,[1]);
});

test('an unsorted page cannot advance over an earlier command',async t=>{
  const f=fixture(t);
  await f.append(2);
  await f.append(1);
  await f.channel.tick();
  assert.equal(f.saved.after,0);
  assert.deepEqual(f.received,[]);
  assert.equal(f.errors.length,1);
  f.rows.reverse();
  await f.channel.tick();
  assert.deepEqual(f.received,[1,2]);
});

test('a stalled read is aborted and the next poll recovers the page', {timeout:5000}, async t=>{
  const f=fixture(t);
  const original=f.home.api;
  await f.append(1);
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  let bound;
  t.mock.method(AbortSignal,'timeout',ms=>{bound=ms;return timeout(20)});
  const transport=withPhoneTimeout(async (_, {signal})=>
    new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
  const home=new Home({relay:'https://local.invalid',fetchImpl:transport});
  f.home.api=home.api.bind(home);
  const guard=setTimeout(()=>{},2000);
  try {await f.channel.tick()} finally {clearTimeout(guard)}
  assert.equal(bound,15000);
  assert.equal(f.errors.length,1);
  assert.equal(f.saved.after,0);
  f.home.api=original;
  await f.channel.tick();
  assert.deepEqual(f.received,[1]);
});
