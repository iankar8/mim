import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as A from '../client/aim.mjs';

test('owner tasks share a refresh, recover from transient failures and respect backoff and newer snapshots', async t => {
  await A.ready;
  const sender = A.newDevice(), device = A.newDevice(), identity = A.newIdentity();
  const cert = A.certify(identity, { handle:'test', home_id:'sender', sign_key:sender.sign_pub, box_key:sender.box_pub, agents:['claude'] });
  const titles = {}, acked = new Set();
  const claimedId = i => 't_' + String(1000+i).padStart(8, '0');
  for (let i=0; i<60; i++) titles[claimedId(i)] = 'Claimed task '+i;
  let page = [], tasks = [], reads = 0, polls = 0, nextRead;
  function deliver(start, count) {
    tasks = [];
    page = Array.from({length:count}, (_, i) => {
      const id = 't_' + String(start+i).padStart(8, '0');
      const title = titles[id] = 'Owner task ' + id;
      // Owner tasks stay open. The same list can also include unrelated work claimed by an agent.
      tasks.push({id, to_agent:'me', state:'open'},
        {id:claimedId(start+i), to_agent:'claude', state:'claimed', claimed_by:'claude', lease_until:123});
      const envelope = A.seal(sender, {handle:'test', agent:'claude', home:'sender'},
        {handle:'test', agent:'me'}, device.box_pub, {task:{id, title}});
      return {id:'msg'+(start+i), from_handle:'test', from_home:'sender', to_agent:'me', envelope};
    });
  }

  const relay = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const send = value => res.end(JSON.stringify(value));
    if (req.url === '/v2/inbox') {
      polls++;
      return send({messages:page.filter(row => !acked.has(row.id))});
    }
    if (req.url === '/v2/identity/test') return send({identity_key:identity.pub, homes:[{home_id:'sender', cert}]});
    if (req.url === '/v2/ack') for (const id of JSON.parse(Buffer.concat(body)).ids) acked.add(id);
    if (req.url === '/v2/task/list') {
      assert.equal(req.headers.authorization, 'Bearer test');
      reads++;
      const action = nextRead;
      nextRead = undefined;
      if (action) return action(res, tasks);
      return send({tasks});
    }
    send({ok:true, homes:[]});
  });
  relay.on('upgrade', (_req, socket) => socket.destroy());
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }
  const relayPort = await listen(relay);
  const picker = createServer(), port = await listen(picker);
  await new Promise(resolve => picker.close(resolve));
  const dir = mkdtempSync(join(tmpdir(), 'mim-owner-tasks-'));
  mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir, 'task-titles.json'), JSON.stringify(titles));
  writeFileSync(join(dir, 'secrets/bench.json'), JSON.stringify({handle:'test', api_token:'local',
    home:{device, home_id:'receiver', handle:'test', home_token:'test', agents:[]}}), {mode:0o600});
  writeFileSync(join(dir, 'security'), `#!/bin/sh
case "$1:$5" in
find-generic-password:bench) /bin/cat "$HOME/secrets/bench.json";;
find-generic-password:*) exit 44;;
esac
`, {mode:0o700});
  const child = spawn(process.execPath, [fileURLToPath(new URL('../home/main.mjs', import.meta.url))], {
    cwd:dir, stdio:['ignore','ignore','inherit'], env:{PATH:dir, HOME:dir, AIM_HOME_DIR:dir, AIM_WORK_DIR:dir,
      AIM_KEY_NS:'bench', AIM_PORT:String(port), AIM_RELAY:'http://127.0.0.1:'+relayPort, AIM_POLL_MS:'150',
      AIM_AGENTS:',', AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1', AIM_SELFTEST:'0', AIM_NO_MCP_AUTOCONFIG:'1',
      AIM_PROJECTS_IDLE_SYNC:'0', AIM_IDLE_QUEUE:'0'}
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    relay.closeAllConnections();
    relay.close();
    rmSync(dir, {recursive:true, force:true});
  });
  const api = async (route, body) => {
    const response = await fetch('http://127.0.0.1:'+port+'/api/'+route, {
      headers:{'x-aim-token':'local'}, ...(body && {method:'POST', body:JSON.stringify(body)})
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  async function until(label, check) {
    const end = Date.now()+20000;
    while (Date.now()<end) {
      assert.equal(child.exitCode, null);
      if (await check()) return;
      await wait(35);
    }
    assert.fail('Timed out waiting for '+label);
  }
  const working = async () => (await api('tray')).working.map(row => row.task);
  const expected = () => tasks.filter(task => task.state === 'claimed').map(task => titles[task.id]);
  const applied = async n => acked.size === n && (await working())[0] === expected()[0];
  await until('startup', () => polls > 0);

  deliver(0, 12);
  await until('first page', () => applied(12));
  assert.deepEqual(await working(), expected());
  assert.equal(reads, 1, 'one background read per owner page');

  let release;
  nextRead = (res, snapshot) => { release = () => res.end(JSON.stringify({tasks:snapshot})); };
  await api('task/close', {id:tasks[0].id});
  await until('held response', () => release);
  nextRead = res => res.destroy();
  deliver(12, 3);
  await until('retry after a dropped read', () => applied(15));
  assert.equal(reads, 4, 'one blocked read, one failed read and one retry after the initial page');
  assert.deepEqual((await api('task/list', {})).tasks.map(row => row.title), tasks.map(task => titles[task.id]));
  assert.equal(reads, 5, 'manual list requests still read the relay');
  release();
  const boundary = polls;
  await until('late response and next polls', () => polls >= boundary+2);
  assert.deepEqual(await working(), expected(), 'the late response cannot replace newer work');

  const prior = expected();
  const drop = res => { nextRead = drop; res.destroy(); };
  nextRead = drop;
  deliver(15, 2);
  await until('persistent outage', () => acked.size === 17 && reads >= 7);
  const offline = polls;
  await until('retry bound', () => polls >= offline+2);
  assert.equal(reads, 7);
  assert.deepEqual(await working(), prior);

  nextRead = res => res.writeHead(429).end('{}');
  deliver(17, 2);
  await until('rate limit', () => acked.size === 19 && reads >= 8);
  const limited = polls;
  await until('no retry after an HTTP rejection', () => polls >= limited+2);
  assert.equal(reads, 8);
  assert.deepEqual(await working(), prior);

  deliver(19, 1);
  await until('new page after failures', () => applied(20));
  assert.equal(reads, 9);
  assert.deepEqual(await working(), expected());

  nextRead = res => res.writeHead(503).end('{}');
  deliver(20, 12);
  await until('transient 503', () => applied(32));
  assert.equal(reads, 11, 'only one replacement for all 12 owner events');
  assert.deepEqual(await working(), expected());

  let aborted = false;
  nextRead = res => {
    res.on('close', () => { aborted = !res.writableEnded; });
    // A valid backup can take longer than a second while the other
    // loopback HTTP sockets are free to carry ongoing inbox traffic.
    nextRead = (backup, snapshot) => {
      setTimeout(() => backup.end(JSON.stringify({tasks:snapshot})), 1500);
    };
  };
  deliver(32, 12);
  await until('delivery while the shared read is stalled', () => acked.size === 44);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'task-titles.json'), 'utf8')), titles);
  await until('stalled read released and replaced', async () => aborted && await applied(44));
  assert.equal(reads, 13);
  assert.deepEqual(await working(), expected());

  const latest = expected();
  const unavailable = res => { nextRead = unavailable; res.writeHead(503).end('{}'); };
  nextRead = unavailable;
  deliver(44, 2);
  await until('two 503 responses', () => acked.size === 46 && reads >= 15);
  const failed = polls;
  await until('no more attempts', () => polls >= failed+2);
  assert.equal(reads, 15);
  assert.deepEqual(await working(), latest);

  for (const [start, code, total] of [[46,429,16],[48,503,17]]) {
    nextRead = res => res.writeHead(code, {'Retry-After':'30'}).end('{}');
    deliver(start, 2);
    await until('server backoff', () => acked.size === start+2 && reads >= total);
    const rejected = polls;
    await until('respect Retry-After', () => polls >= rejected+2);
    assert.equal(reads, total);
    assert.deepEqual(await working(), latest);
  }

  nextRead = res => { release = () => res.writeHead(503).end('{}'); };
  deliver(50, 1);
  await until('superseded page', () => acked.size === 51 && reads === 18);
  deliver(51, 1);
  await until('newer successful page', () => applied(52));
  release();
  const superseded = polls;
  await until('superseded 503', () => polls >= superseded+2);
  assert.equal(reads, 19, 'a superseded read cannot launch a retry');
  assert.deepEqual(await working(), expected());

  let replacementFailed = false;
  nextRead = (res, snapshot) => {
    release = () => res.end(JSON.stringify({tasks:snapshot}));
    nextRead = backup => {
      backup.writeHead(503).end('{}');
      replacementFailed = true;
    };
  };
  deliver(52, 2);
  await until('failed backup while the first read is slow', () => replacementFailed && acked.size === 54);
  release();
  await until('slow original remains viable', () => applied(54));
  assert.equal(reads, 21);
  const slow = expected();
  assert.deepEqual(await working(), slow);

  for (const [start, code, total] of [[54,429,22],[56,503,23]]) {
    nextRead = res => {
      res.writeHead(code, code === 503 ? {'Retry-After':'30'} : {});
      res.write('{"error":');
      setTimeout(() => res.destroy(), 100);
    };
    deliver(start, 2);
    await until('partial backoff response', () => acked.size === start+2 && reads >= total);
    const partial = polls;
    await until('backoff survives a dropped body', () => polls >= partial+3);
    assert.equal(reads, total, 'backoff headers preclude a replacement');
    assert.deepEqual(await working(), slow);
  }

  // Hold two of four HTTP sockets so the singleton and its backup
  // face the same queue pressure as the two-socket HTTPS agent.
  const held = [];
  for (let i=0; i<2; i++) {
    nextRead = res => held.push(res);
    await api('task/close', {id:tasks[0].id});
    await until('occupied socket', () => held.length === i+1);
  }
  let originalClosed = false, backupClosed = false;
  nextRead = (res, snapshot) => {
    res.on('close', () => { originalClosed = !res.writableEnded; });
    release = () => res.end(JSON.stringify({tasks:snapshot}));
    nextRead = standby => {
      standby.on('close', () => { backupClosed = !standby.writableEnded; });
    };
  };
  const started = performance.now();
  deliver(58, 1);
  const original = expected();
  await until('poll needs a socket', () => acked.size === 59 && reads === 27 && (originalClosed || backupClosed));
  assert.ok(performance.now()-started >= 14000, 'a singleton skips the five-second backup');
  assert.equal(backupClosed, true, 'the backup yields to the waiting poll');
  assert.equal(originalClosed, false, 'the first response is still viable');

  for (const res of held) res.writeHead(503).end('{}');
  nextRead = unavailable;
  deliver(59, 1);
  await until('both newer attempts failed', () => acked.size === 60 && reads === 29);
  await wait(1100); // Cross a demand check after the failed refresh.
  assert.equal(originalClosed, false, 'a failed refresh does not supersede the original');
  release();
  await until('slow singleton still updates the tray', async () => (await working())[0] === original[0]);
  assert.deepEqual(await working(), original);
  assert.equal(reads, 29);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'task-titles.json'), 'utf8')), titles);
});
