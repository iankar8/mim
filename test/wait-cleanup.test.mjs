import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {subscribe} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// In the child, observe only the long waits and inject arrivals through the daemon's own bus.
if (process.env.MIM_WAIT_PROBE === '1') {
  const {bus} = await import('../home/bus.mjs');
  const timers = new Set(), set = global.setTimeout, clear = global.clearTimeout;
  global.setTimeout = (fn, ms, ...args) => {
    const timer = set(fn, ms, ...args);
    if (ms === 287000) timers.add(timer);
    return timer;
  };
  global.clearTimeout = timer => { timers.delete(timer); clear(timer); };
  let requests = 0, late = 0, warnings = 0, pipeline;
  process.on('warning', warning => { if (warning.name === 'MaxListenersExceededWarning') warnings++; });
  subscribe('http.server.request.start', ({request, response, socket}) => {
    if (request.url !== '/api/wait') return;
    if (request.headers['x-test-pipeline']) pipeline = socket;
    requests++;
    const end = response.end;
    response.end = function(...args) {
      if (this.destroyed || socket.destroyed) late++;
      return end.apply(this, args);
    };
    const drop = request.headers['x-test-drop'];
    if (drop === 'before') request.once('end', () => response.destroy());
    if (drop === 'during' || drop === 'after') bus.once('newListener', name => {
      if (name !== 'arrive') return;
      if (drop === 'during') response.destroy();
      else setImmediate(() => { bus.emit('arrive','bench'); response.destroy(); });
    });
  });
  process.on('message', agent => {
    if (agent) bus.emit('arrive', agent);
    setImmediate(() => process.send({requests, late, listeners:bus.listenerCount('arrive'), timers:timers.size,
      warnings, closeListeners:pipeline?.listenerCount('close')}));
  });
} else test('POST /api/wait releases disconnected callers and preserves healthy waits', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mim-wait-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const account = JSON.stringify({handle:'test', api_token:'local', home:{home_id:'test', home_token:'test'}});
  mkdirSync(join(dir,'secrets'));
  writeFileSync(join(dir,'secrets/bench.json'), account);
  writeFileSync(join(dir,'security'), '#!/bin/sh\n[ "$5" = bench ] || exit 44\necho \'' + account + '\'\n', {mode:0o700});
  mkdirSync(join(dir,'queue/bench'), {recursive:true});
  writeFileSync(join(dir,'queue/bench/canary-state.json'), JSON.stringify({at:Date.now(),ok:true,ran:1}));
  const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const relay = createServer((req, res) => res.end('{"ok":true,"messages":[],"tasks":[],"homes":[]}'));
  relay.on('upgrade', (req, socket) => socket.destroy());
  const relayPort = await listen(relay);
  t.after(() => { relay.close(); relay.closeAllConnections(); });
  const picker = createServer(), port = await listen(picker);
  await new Promise(done => picker.close(done));
  const daemon = spawn(process.execPath, ['--import', fileURLToPath(import.meta.url),
    fileURLToPath(new URL('../home/main.mjs', import.meta.url))], {
    cwd:dir, stdio:['ignore','ignore','inherit','ipc'],
    env:{PATH:dir, HOME:dir, AIM_HOME_DIR:dir, AIM_KEY_NS:'bench', AIM_AGENTS:'bench',
      AIM_PORT:String(port), AIM_RELAY:'http://127.0.0.1:'+relayPort, MIM_WAIT_PROBE:'1',
      AIM_SELFTEST:'0', AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1', AIM_NO_MCP_AUTOCONFIG:'1',
      AIM_PROJECTS_IDLE_SYNC:'0', AIM_IDLE_QUEUE:'0'}
  });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit');
      daemon.kill();
      await exited;
    }
  });
  const url = 'http://127.0.0.1:'+port+'/api/wait', headers = {'x-aim-token':'local'};
  const body = JSON.stringify({agent:'bench',timeout_s:287});
  const post = (data=body, extra={}) => fetch(url, {method:'POST', headers:{...headers,...extra},
    body:data, signal:AbortSignal.timeout(10000)});
  const probe = async (agent='') => {
    const reply = once(daemon, 'message', {signal:AbortSignal.timeout(5000)});
    daemon.send(agent);
    return (await reply)[0];
  };
  const until = async check => {
    const end = Date.now()+5000;
    while (!await check()) {
      assert.equal(daemon.exitCode, null);
      assert.ok(Date.now() < end, 'daemon failed to reach expected state');
      await delay(10);
    }
  };
  await until(() => post('{"agent":"unknown"}').then(r => r.status === 400, () => false));
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(JSON.stringify({agent:'bench',data:'x'.repeat(65536)}))).status, 413);
  assert.equal((await post(body, {'x-aim-token':'wrong'})).status, 401);
  for (const name of ['inbox','replies','tasks']) {
    const queue = join(dir,'queue/bench',name);
    mkdirSync(queue, {recursive:true});
    writeFileSync(join(queue,'item.json'), '{}');
    assert.deepEqual(await (await post()).json(), {ready:true});
    rmSync(join(queue,'item.json'));
  }
  assert.equal((await probe()).listeners, 0);

  // Watch the same keep-alive connection with one active response, a full pipeline and then one again.
  const raw = 'POST /api/wait HTTP/1.1\r\nHost: 127.0.0.1:'+port+
    '\r\nx-aim-token: local\r\nx-test-pipeline: 1\r\nContent-Length: '+body.length+'\r\n\r\n'+body;
  const pipeline = connect(port, '127.0.0.1');
  t.after(() => pipeline.destroy());
  await once(pipeline, 'connect');
  let data = '';
  pipeline.on('data', chunk => { data += chunk; });
  pipeline.write(raw);
  await until(async () => (await probe()).listeners === 1);
  const single = await probe();
  pipeline.write(raw.repeat(63));
  await until(async () => (await probe()).listeners === 64);
  const queued = await probe();
  assert.equal(queued.closeListeners, single.closeListeners+1);
  assert.equal(queued.warnings, 0);
  await probe('bench');
  await until(() => data.split('{"ready":true}').length-1 === 64);
  pipeline.write(raw);
  await until(async () => (await probe()).listeners === 1);
  assert.equal((await probe()).closeListeners, single.closeListeners);
  pipeline.write(raw.repeat(63));
  await until(async () => (await probe()).listeners === 64);
  pipeline.destroy();
  await until(async () => (await probe()).listeners === 0);
  assert.equal((await probe()).timers, 0);

  const live = post().then(r => r.json());
  await Promise.race([
    until(async () => (await probe()).listeners === 1),
    live.then(value => assert.fail('unexpected early answer '+JSON.stringify(value)))
  ]);
  // Disconnect in the body, then disconnect one active and one queued HTTP/1.1 response.
  for (const partial of [true,false]) {
    const before = await probe();
    const socket = connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    socket.write(partial ? raw.slice(0,-1) : raw.repeat(2));
    await until(async () => partial ? (await probe()).requests > before.requests : (await probe()).listeners === 3);
    socket.destroy();
  }
  await until(async () => (await probe()).listeners === 1);
  for (const drop of ['before','during']) {
    const before = await probe();
    await assert.rejects(post(body, {'x-test-drop':drop}), {name:'TypeError'});
    const after = await probe();
    assert.equal(after.requests, before.requests+1);
    assert.equal(after.listeners, 1);
    assert.equal(after.timers, 1);
  }
  assert.equal((await probe('other')).listeners, 1);
  await probe('bench');
  assert.deepEqual(await live, {ready:true});
  await assert.rejects(post(body, {'x-test-drop':'after'}), {name:'TypeError'});
  const start = Date.now();
  assert.deepEqual(await (await post('{"agent":"bench","timeout_s":1}')).json(), {ready:false});
  assert.ok(Date.now()-start >= 900);
  const done = await probe('bench');
  assert.equal(done.listeners, 0);
  assert.equal(done.timers, 0);
  assert.equal(done.late, 0);
  assert.equal(done.warnings, 0);
});
