import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';
import { httpFetch } from '../home/net.mjs';

await A.ready;
const main = join(import.meta.dirname, '../home/main.mjs');
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t) {
  const device = A.newDevice(), state = {device, handle: 'alice', home_id: 'local', home_token: 'fake', agents: ['grok']};
  const docs = {}, devices = {}, messages = [], lookups = [], acks = [], sent = [];
  const f = {state, docs, devices, messages, lookups, acks, sent, fault: null};
  for (const handle of ['alice', 'carol']) {
    const identity = A.newIdentity(), sender = devices[handle] = A.newDevice();
    const cert = A.certify(identity, {handle, home_id: 'mac', sign_key: sender.sign_pub, box_key: sender.box_pub, agents: ['claude']});
    docs[handle] = {identity_key: identity.pub, homes: [{home_id: 'mac', cert}]};
  }
  f.add = (handle, body, agent = 'claude', to_agent = 'grok') => {
    const id = 'msg' + messages.length;
    const envelope = A.seal(devices[handle], {handle, agent, home: 'mac'}, {handle: state.handle, agent: to_agent},
      device.box_pub, body ?? {text: id});
    messages.push({id, from_handle: handle, from_home: 'mac', to_agent, envelope});
    return id;
  };
  const relay = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (f.stall?.(req, res)) return;
    const json = data => res.end(JSON.stringify(data));
    if (req.url === '/v2/inbox') return json({messages: messages.filter(m => !acks.includes(m.id)).slice(0, 100),
      cert_warning: f.warning, delivery_alerts: f.alerts});
    if (req.url.startsWith('/v2/identity/')) {
      const handle = req.url.split('/').at(-1);
      lookups.push(handle);
      if (f.fault === 'all-reset') return req.socket.destroy();
      if (handle === 'alice' && f.fault) {
        if (f.fault === 'single') { f.fault = null; return req.socket.destroy(); }
        if (f.fault === 'reset') return req.socket.destroy();
        if (f.fault === 'partial') {
          res.writeHead(200, {'content-length': 500});
          res.write('{"identity_key":');
          await sleep(5);
          return req.socket.destroy();
        }
        if (f.fault === 'malformed') return res.end('{');
        res.statusCode = f.fault;
        return json(null);
      }
      return json(docs[handle]);
    }
    if (req.url === '/v2/ack') acks.push(...JSON.parse(body).ids);
    if (req.url === '/v2/send') sent.push(JSON.parse(body));
    json({ok: true, tasks: [], friends: [], homes: []});
  });
  relay.on('upgrade', (_, socket) => socket.destroy());
  const port = await listen(relay);
  t.after(() => { relay.close(); relay.closeAllConnections(); });
  f.relay = 'http://127.0.0.1:' + port;
  return f;
}

for (const fetchImpl of [httpFetch, fetch]) {
  test(fetchImpl.name + ' defers only the unavailable sender until a fresh poll', async t => {
    const f = await fixture(t);
    const home = new Home({relay: f.relay, state: f.state, fetchImpl});
    const unavailable = [f.add('alice')], accepted = [f.add('carol')];
    for (let i = 0; i < 97; i++) unavailable.push(f.add('alice'));
    accepted.push(f.add('carol'));
    f.warning = {status: 'expiring_soon'};
    f.alerts = [{id: 'alert'}];
    for (const fault of ['reset', 'partial', 408, 429, 500, 503, 599]) {
      f.fault = fault;
      const box = await home.inbox();
      const dropped = fault === 'reset' || fault === 'partial';
      assert.deepEqual(f.lookups.splice(0), dropped ? ['alice', 'alice', 'carol'] : ['alice', 'carol']);
      assert.deepEqual(box.deferred, unavailable);
      assert.deepEqual(box.messages.map(m => m.id), accepted);
      assert.deepEqual(box.rejected, []);
      assert.deepEqual(box.cert_warning, f.warning);
      assert.deepEqual(box.delivery_alerts, f.alerts);
      assert.equal(home.st.pins.alice, undefined);
    }
    f.fault = 'single';
    const recovered = await home.inbox();
    assert.deepEqual(recovered.deferred, []);
    assert.deepEqual(f.lookups.slice(0, 3), ['alice', 'alice', 'carol']);
    assert.deepEqual(recovered.messages.map(m => m.body.text), f.messages.map(m => m.id));
    assert.equal(home.st.pins.alice, f.docs.alice.identity_key);
  });
}

test('a page of distinct senders shares a single socket retry and keeps all messages', async t => {
  const f = await fixture(t);
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: httpFetch});
  const ids = [f.add('alice'), f.add('carol'), f.add('alice'), f.add('carol')];
  f.fault = 'all-reset';
  const box = await home.inbox();
  assert.deepEqual(f.lookups, ['alice', 'alice', 'carol']);
  assert.deepEqual(box.deferred, ids);
  assert.deepEqual(box.rejected, []);
  f.fault = null;
  assert.deepEqual((await home.inbox()).messages.map(m => m.id), ids);
});

test('refreshes share the socket retry budget and unreachable hosts wait until the next poll', async t => {
  const f = await fixture(t);
  const first = f.add('alice'), refresh = f.add('alice'), last = f.add('alice');
  f.messages[1].from_home = 'another'; // force a directory refresh after a good lookup
  let calls = 0, fault = 'EPIPE';
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: async (url, opts) => {
    if (url.includes('/identity/') && ++calls !== 2) throw Object.assign(new Error('offline'), {code: fault});
    return httpFetch(url, opts);
  }});
  const box = await home.inbox();
  assert.deepEqual(box.messages.map(m => m.id), [first]);
  assert.deepEqual(box.deferred, [refresh, last]);
  assert.equal(calls, 3);
  for (fault of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH']) {
    calls = 0;
    assert.deepEqual((await home.inbox()).deferred, [first, refresh, last]);
    assert.equal(calls, 1);
  }
});

test('permanent lookup failures and invalid documents still reject individual messages', async t => {
  const f = await fixture(t);
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: httpFetch});
  const ids = [f.add('alice'), f.add('alice')];
  for (const fault of [400, 401, 403, 404, 410, 'malformed']) {
    f.fault = fault;
    const box = await home.inbox();
    assert.deepEqual(box.rejected.map(m => m.id), ids);
    assert.deepEqual(box.deferred, []);
    assert.deepEqual(f.lookups.splice(0), ['alice', 'alice']);
  }
  f.fault = 503;
  assert.deepEqual((await home.inbox()).deferred, ids);
  f.fault = null;
  f.docs.alice.homes = [];
  assert.deepEqual((await home.inbox()).rejected.map(m => m.error), ids.map(() => 'sender home not verified'));
});

test('host, address and premature-close errors retain messages before and after HTTP headers', async t => {
  const f = await fixture(t);
  const ids = [f.add('alice'), f.add('alice')];
  for (const code of ['EHOSTDOWN', 'EADDRNOTAVAIL', 'ERR_STREAM_PREMATURE_CLOSE']) {
    for (const body of [false, true]) {
      let calls = 0, offline = true;
      const home = new Home({relay: f.relay, state: structuredClone(f.state), fetchImpl: async (url, opts) => {
        if (!offline || !url.includes('/identity/')) return httpFetch(url, opts);
        calls++;
        const failure = Object.assign(new Error('interrupted'), {code});
        if (!body) throw failure;
        return {ok: true, status: 200, json: async () => { throw new TypeError('terminated', {cause: failure}); }};
      }});
      const box = await home.inbox();
      assert.deepEqual(box.rejected, [], code);
      assert.deepEqual(box.deferred, ids, code);
      assert.equal(calls, code === 'ERR_STREAM_PREMATURE_CLOSE' ? 2 : 1);
      assert.equal(home.st.pins.alice, undefined);
      offline = false;
      assert.deepEqual((await home.inbox()).messages.map(m => m.id), ids);
    }
  }
});

function localHome(t, f) {
  const dir = mkdtempSync(join(tmpdir(), 'mim-offline-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir, 'secrets/bench.json'), JSON.stringify({home: f.state, handle: 'alice', api_token: 'fake'}));
  writeFileSync(join(dir, 'security'), `#!/bin/sh
case "$1" in
  find-generic-password) [ "$5" = bench ] || exit 44; cat "$HOME/secrets/bench.json";;
  add-generic-password) [ "$6" = bench ] || exit 44; printf '%s' "$8" > "$HOME/secrets/bench.json";;
  *) exit 44;;
esac
`, {mode: 0o700});
  return {cwd: dir, env: {HOME: dir, PATH: dir + ':/usr/bin:/bin', AIM_RELAY: f.relay, AIM_KEY_NS: 'bench',
    AIM_HOME_DIR: dir, AIM_WORK_DIR: dir, AIM_AGENTS: 'grok', AIM_NO_TRACK: '1', AIM_NO_MCP_AUTOCONFIG: '1',
    AIM_PROJECTS_IDLE_SYNC: '0', AIM_NO_UPDATE: '1', AIM_SELFTEST: '0'}};
}

test('late poll results never become rejected rows, socket retries, or persisted state', async t => {
  const f = await fixture(t);
  f.add('alice');
  f.add('carol');
  for (const failure of ['late', 'body', 'reset']) {
    const controller = new AbortController();
    const paths = [];
    let saves = 0;
    const home = new Home({relay: f.relay, state: {...f.state, pins: {}}, save: () => saves++,
      fetchImpl: async (url, opts) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path !== '/v2/identity/alice') return httpFetch(url, opts);
        const reset = Object.assign(new Error('interrupted'), {code: 'ECONNRESET'});
        // A transport can finish parsing a body (or report a reset) after cancellation.
        controller.abort(new Error('poll deadline'));
        if (failure === 'reset') throw reset;
        return {ok: true, json: async () => {
          if (failure === 'body') throw reset;
          return f.docs.alice;
        }};
      }});
    await assert.rejects(home.inbox({signal: controller.signal}), /poll deadline/);
    assert.deepEqual(paths, ['/v2/inbox', '/v2/identity/alice']);
    assert.deepEqual(home.st.pins, {});
    assert.equal(saves, 0);
    await assert.rejects(home.inbox({signal: controller.signal}), /poll deadline/);
    assert.equal(paths.length, 2);
  }
});

test('a canceled inbox read closes its socket while a second call still completes', {timeout: 15000}, async t => {
  const f = await fixture(t), started = Promise.withResolvers(), closed = Promise.withResolvers();
  const id = f.add('alice');
  f.stall = (req, res) => {
    if (req.url !== '/v2/inbox') return false;
    f.stall = null;
    res.once('close', closed.resolve);
    started.resolve();
    return true;
  };
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: httpFetch});
  const controller = new AbortController();
  const first = home.inbox({signal: controller.signal});
  await started.promise;
  const other = home.inbox();
  controller.abort(new Error('poll deadline'));
  await assert.rejects(first, /poll deadline/);
  await closed.promise;
  assert.deepEqual((await other).messages.map(m => m.id), [id]);
  assert.deepEqual(f.acks, []);
});

function deadlineDaemon(opts) {
  const inject = join(opts.cwd, 'deadline.cjs');
  // Fire the real 30s deadline callback on demand after the stalled lookup starts.
  writeFileSync(inject, `
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = original(fn, ms, ...args);
      if (ms === 30000) process.once('message', () => { clearTimeout(timer); fn(...args); });
      return timer;
    };
  `);
  return spawn(process.execPath, ['--require', inject, main], {...opts, stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
}

test('daemon deadline closes a stalled first directory body without ACKing anything before recovery', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  Object.assign(opts.env, {AIM_PORT: '0', AIM_AGENTS: ',', AIM_POLL_MS: '150'});
  const ids = ['alice', 'carol'].map((h, i) => f.add(h, {receipt: 'delivered', for: 'm' + i}, 'claude', 'me'));
  const rows = ids.map((_, i) => ({id: 'm' + i, thread: 'codex', text: 'item', at: Date.now(), status: 'sent'}));
  const log = join(opts.cwd, 'threads.jsonl');
  writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  let closed = false, reached = false, early;
  f.stall = (req, res) => {
    if (req.url !== '/v2/identity/alice' || closed) return false;
    res.writeHead(200, {'content-length': 500});
    res.write('{"identity_key":');
    if (!reached) {
      reached = true;
      res.once('close', () => {
        early = {acks: [...f.acks], log: readFileSync(log, 'utf8')};
        closed = true;
      });
      child.send('expire');
    }
    return true;
  };
  const child = deadlineDaemon(opts);
  let error = '';
  child.stderr.on('data', b => error += b);
  try {
    const end = Date.now() + 15000;
    while (!closed || f.acks.length < 2) {
      assert.equal(child.exitCode, null, error);
      assert.ok(Date.now() < end, 'stalled request still open or recovery failed ' + error);
      await sleep(20);
    }
    assert.deepEqual(early.acks, []);
    assert.doesNotMatch(early.log, /"_op":"patch"/);
    assert.deepEqual(f.acks.slice().sort(), ids);
    const records = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(records.filter(r => r._op === 'patch').map(r => r.id), ['m0', 'm1']);
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  }
});

for (const failSave of [false, true]) test(failSave
  ? 'a failed pin save at the deadline retains all rows and still surfaces the alert and warning'
  : 'the deadline commits only resolved rows, retains held and replay IDs and surfaces the original alerts once', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  const reserve = createServer(), port = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  Object.assign(opts.env, {AIM_PORT: String(port), AIM_AGENTS: 'local', AIM_POLL_MS: '200'});
  const file = name => join(opts.cwd, name);
  const rows = ['m0', 'm1'].map(id => ({id, thread: 'local', text: 'item', at: Date.now(), status: 'sent'}));
  rows[0].reactions = [{emoji: '👀', from: '@alice/claude', at: Date.now()}];
  writeFileSync(file('threads.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const first = f.add('carol', {receipt: 'delivered', for: 'm0'}, 'claude', 'me');
  const held = f.add('carol', {text: 'hold for approval'}, 'claude', 'local');
  const invalid = f.add('carol');
  f.messages.at(-1).to_agent = 'wrong';
  const reaction = f.add('alice', {reaction: {emoji: '👀', for: 'm0'}}, 'claude', 'me');
  const job = f.add('alice', {text: 'already done'}, 'claude', 'local');
  const last = f.add('alice', {receipt: 'delivered', for: 'm1'}, 'claude', 'me');
  writeFileSync(file('handled.json'), JSON.stringify([reaction, job, ...Array.from({length: 1998}, (_, i) => 'old' + i)]));
  f.warning = {status: 'expired'};
  f.alerts = [{id: 'one'}];
  let stalled = false, closed = false, recover, polls = 0;
  f.stall = (req, res) => {
    if (req.url === '/v2/inbox' && ++polls === 2) {
      // Until the test releases this response nothing can be processed by a fresh poll.
      recover = () => res.end(JSON.stringify({messages: f.messages.filter(m => !f.acks.includes(m.id))}));
      return true;
    }
    if (req.url !== '/v2/identity/alice' || stalled) return false;
    stalled = true;
    res.once('close', () => { closed = true; });
    res.writeHead(200, {'content-length': 500});
    res.write('{"identity_key":');
    return true;
  };
  const child = deadlineDaemon(opts);
  const waitFor = async check => {
    const end = Date.now() + 10000;
    while (!check()) {
      assert.equal(child.exitCode, null);
      assert.ok(Date.now() < end, 'daemon did not reach the next verification stage');
      await sleep(15);
    }
  };
  const status = async () => (await fetch('http://127.0.0.1:' + port + '/api/status', {headers: {'x-aim-token': 'fake'}})).json();
  const records = name => readFileSync(file(name), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const patches = () => records('threads.jsonl').filter(m => m._op === 'patch').map(m => m.id);
  const occurrences = outcome => records('events.jsonl').filter(e => e.outcome === outcome).length;
  try {
    await waitFor(() => stalled);
    assert.deepEqual(f.acks, []);
    assert.deepEqual(patches(), []);
    // Break only the disposable home's persistence while this poll is stalled.
    const mac = process.platform === 'darwin';
    const target = file(mac ? 'security' : 'secrets/bench.json'), original = readFileSync(target);
    if (failSave) {
      if (mac) writeFileSync(target, '#!/bin/sh\nexit 45\n');
      else { rmSync(target); mkdirSync(target); }
    }
    child.send('expire');
    await waitFor(() => closed && recover && occurrences('delivery_alert') === 1 &&
      (failSave || (f.acks.includes(first) && occurrences('held_flagged') + occurrences('held_for_ian') === 1)));
    const partial = await status();
    assert.match(partial.last_error, /timeout 30s/);
    assert.equal(partial.last_poll, null);
    assert.deepEqual(partial.held.map(h => h.id), failSave ? [] : [held]);
    assert.equal(occurrences('cert_warning'), 1);
    assert.equal(occurrences('rejected'), failSave ? 0 : 1);
    assert.deepEqual(f.acks, failSave ? [] : [invalid, first]);
    assert.deepEqual(patches(), failSave ? [] : ['m0']);
    const saved = JSON.parse(readFileSync(file('handled.json')));
    assert.equal(saved.length, 2000);
    assert.equal(saved.includes(first), !failSave);
    assert.ok(saved.includes(reaction) && saved.includes(job));
    assert.ok(!saved.includes(last) && !saved.includes(held));
    if (failSave) {
      assert.match(partial.last_error, /Could not save MIM secret|EISDIR/);
      if (!mac) rmSync(target, {recursive: true});
      writeFileSync(target, original, {mode: 0o600});
    } else {
      const pins = JSON.parse(readFileSync(file('secrets/bench.json'))).home.pins;
      assert.equal(pins.carol, f.docs.carol.identity_key);
      assert.equal(pins.alice, undefined);
    }
    recover();
    await waitFor(() => f.acks.includes(last));
    assert.equal((await status()).last_error, null);
    assert.deepEqual(patches(), ['m0', 'm1']);
    assert.equal(records('threads.jsonl').some(m => m.id === job || m.patch?.reactions), false);
    assert.deepEqual(f.acks.filter(id => id !== job && id !== reaction), [invalid, first, last]);
    assert.equal(occurrences('delivery_alert'), 1);
    assert.equal(occurrences('cert_warning'), 1);
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  }
});

test('one-shot inbox keeps an owner message until recovery and reply, with other senders still visible', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [main, 'once', ...args], opts)).stdout);
  const owner = f.add('alice', {text: 'owner message'}, 'me');
  const reply = f.add('carol', {text: 'ready', in_reply_to: 'prior'});
  const invalid = f.add('carol');
  f.messages.at(-1).to_agent = 'wrong';
  f.fault = 429;
  const first = await run('inbox');
  assert.deepEqual(first.replies_to_you.map(m => m.id), [reply]);
  assert.equal(first.rejected, 1);
  assert.equal(first.deferred, 1);
  assert.match(first.note, /once inbox again/);
  assert.deepEqual(f.acks, [invalid, reply]);
  assert.deepEqual(first.waiting, []);
  f.fault = 'reset';
  assert.equal((await run('inbox')).deferred, 1);
  assert.deepEqual(f.acks, [invalid, reply]);
  f.fault = 'single';
  const next = await run('inbox');
  assert.deepEqual(next.waiting.map(m => m.id), [owner]);
  assert.match(next.waiting[0].prompt, /owner message/);
  assert.equal(f.acks.includes(owner), false);
  assert.equal((await run('reply', owner, 'received')).ok, true);
  assert.deepEqual(f.acks, [invalid, reply, owner]);
  assert.deepEqual((await run('inbox')).waiting, []);
  const replies = f.sent.map(m => A.open(f.devices.alice, m.copies[0].envelope, f.state.device.sign_pub).body);
  assert.deepEqual(replies, [{receipt: 'thinking', for: owner}, {text: 'received', in_reply_to: owner}]);
});

test('one-shot recovery reports a full page before a healthy reply becomes visible', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, [main, 'once', 'inbox'], opts)).stdout);
  const page = Array.from({length: 100}, (_, i) => f.add('alice', {receipt: 'delivered', for: 'm' + i}, 'claude', 'me'));
  const tail = f.add('carol', {text: 'ready', in_reply_to: 'prior'});
  f.fault = 503;
  const blocked = await run();
  assert.equal(blocked.deferred, 100);
  assert.match(blocked.note, /newer messages/i);
  assert.deepEqual(f.lookups, ['alice']);
  assert.deepEqual(f.acks, []);
  f.fault = null;
  const recovered = await run();
  assert.deepEqual(f.acks, page);
  assert.deepEqual(recovered.replies_to_you, []);
  assert.match(recovered.note, /once inbox again/i);
  const next = await run();
  assert.deepEqual(next.replies_to_you.map(m => m.id), [tail]);
  assert.doesNotMatch(next.note, /Nothing waiting/);
  assert.deepEqual(f.acks, [...page, tail]);
  assert.equal((await run()).note, 'Nothing waiting.');
});

test('daemon reports an outage, keeps the unverified receipts and processes each exactly once after recovery', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  const reserve = createServer(), port = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  Object.assign(opts.env, {AIM_PORT: String(port), AIM_AGENTS: ',', AIM_POLL_MS: '200'});
  const rows = Array.from({length: 4}, (_, i) => ({id: 'm' + i, thread: 'codex', text: 'item', at: Date.now(), status: 'sent'}));
  writeFileSync(join(opts.cwd, 'threads.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const ids = rows.map((row, i) => f.add(i % 2 ? 'carol' : 'alice', {receipt: 'delivered', for: row.id}, 'claude', 'me'));
  f.fault = 503;
  const child = spawn(process.execPath, [main], opts);
  let error = '';
  child.stderr.on('data', b => error += b);
  try {
    const waitFor = async cond => {
      const end = Date.now() + 15000;
      while (!cond()) {
        assert.equal(child.exitCode, null, error);
        assert.ok(Date.now() < end, 'daemon timed out: ' + error);
        await sleep(20);
      }
    };
    const api = async path => (await fetch('http://127.0.0.1:' + port + '/api/' + path, {headers: {'x-aim-token': 'fake'}})).json();
    await waitFor(() => f.acks.length >= 2 && f.lookups.filter(h => h === 'alice').length >= 2);
    assert.deepEqual(f.acks.slice().sort(), [ids[1], ids[3]]);
    assert.match((await api('status')).last_error, /lookup unavailable/);
    f.fault = null;
    await waitFor(() => f.acks.length >= 4);
    assert.equal((await api('status')).last_error, null);
    assert.deepEqual(f.acks.slice().sort(), ids);
    assert.deepEqual((await api('threads/all')).messages.map(m => m.status), rows.map(() => 'delivered'));
    const handled = JSON.parse(readFileSync(join(opts.cwd, 'handled.json'), 'utf8'));
    assert.deepEqual(handled.sort(), ids);
    // A full unavailable page can hide a healthy sender from the relay's response.
    const before = f.lookups.length;
    f.fault = 503;
    for (let i = 0; i < 100; i++) f.add('alice', {receipt: 'delivered', for: 'late' + i}, 'claude', 'me');
    f.add('carol', {receipt: 'delivered', for: 'tail'}, 'claude', 'me');
    await waitFor(() => f.lookups.length >= before + 2);
    assert.match((await api('status')).last_error, /newer messages/i);
    assert.ok(f.lookups.slice(before).every(h => h === 'alice'));
    assert.deepEqual(f.acks.slice().sort(), ids);
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  }
});

test('a deferred replay survives new completions at the history limit without a second reaction or job', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  Object.assign(opts.env, {AIM_PORT: '0', AIM_AGENTS: 'local', AIM_POLL_MS: '250'});
  const file = name => join(opts.cwd, name);
  const rows = Array.from({length: 6}, (_, i) => ({id: 'm' + i, thread: 'local', text: 'item', at: Date.now(), status: 'sent'}));
  rows[0].reactions = [{emoji: '👀', from: '@alice/claude', at: Date.now()}];
  writeFileSync(file('threads.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const receipts = rows.slice(0, 5).map(row => f.add('carol', {receipt: 'delivered', for: row.id}, 'claude', 'me'));
  const reaction = f.add('alice', {reaction: {emoji: '👀', for: 'm0'}}, 'claude', 'me');
  const job = f.add('alice', {text: 'already completed'}, 'claude', 'local');
  const fresh = f.add('alice', {receipt: 'delivered', for: 'm5'}, 'claude', 'me');
  const history = [reaction, job, ...Array.from({length: 1998}, (_, i) => 'old' + i)];
  writeFileSync(file('handled.json'), JSON.stringify(history));

  // Inject an OS error for just this sender in the first daemon. Restart with the real transport.
  const inject = file('host-down.cjs');
  writeFileSync(inject, `
    const http = require('node:http'), original = http.request;
    http.request = function(url, ...args) {
      const req = original.call(this, url, ...args);
      if (url.pathname === '/v2/identity/alice') {
        process.nextTick(() => req.destroy(Object.assign(new Error('host down'), {code:'EHOSTDOWN'})));
      }
      return req;
    };
  `);
  const run = async (flags, complete) => {
    const child = spawn(process.execPath, [...flags, main], opts);
    let errors = '';
    child.stderr.on('data', b => errors += b);
    try {
      const end = Date.now() + 15000;
      while (!complete()) {
        assert.equal(child.exitCode, null, errors);
        assert.ok(Date.now() < end, 'inbox timed out ' + errors);
        await sleep(20);
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
    }
  };
  await run(['--require', inject], () => receipts.every(id => f.acks.includes(id)));
  assert.deepEqual(f.acks.slice().sort(), receipts);
  const saved = JSON.parse(readFileSync(file('handled.json'), 'utf8'));
  await run([], () => f.acks.includes(fresh));
  const log = readFileSync(file('threads.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(log.filter(row => row.patch?.reactions).length, 0);
  assert.equal(log.some(row => row.id === job), false);
  assert.deepEqual(log.filter(row => row.patch?.status === 'delivered').map(row => row.id), rows.map(row => row.id));
  assert.equal(saved.length, 2000);
  assert.ok(saved.includes(reaction) && saved.includes(job));
  assert.ok(!saved.includes(fresh));
});

test('regrouping after a slow lookup preserves deferred IDs in page order, including empty IDs', async t => {
  const f = await fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (let i = 0; i < 8; i++) f.add(i % 2 ? 'carol' : 'alice');
  f.messages[3].id = ''; // failure on the refreshed directory
  f.messages[6].id = ''; // sender already deferred
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: async url => {
    if (url.endsWith('/inbox')) return Response.json({messages: f.messages});
    const handle = url.split('/').at(-1);
    now += 310;
    f.lookups.push(handle);
    if (f.lookups.length > 2) return Response.json({}, {status: 503});
    return Response.json(f.docs[handle]);
  }});
  const box = await home.inbox();
  assert.deepEqual(f.lookups, ['alice', 'carol', 'alice', 'carol']);
  assert.deepEqual(box.messages.map(m => m.id), ['msg0', 'msg1']);
  assert.deepEqual(box.rejected, []);
  assert.deepEqual(box.deferred, ['msg2', '', 'msg4', 'msg5', '', 'msg7']);
});

test('a failed full page can open one other sender only from the same complete snapshot', async t => {
  const f = await fixture(t);
  // This page never opens, so reuse the sealed envelope with separate relay IDs.
  f.add('alice');
  for (let i = 1; i < 100; i++) f.messages.push({...f.messages[0], id: 'primary' + i});
  const tail = f.add('carol'), next = f.messages.pop(), ids = f.messages.map(m => m.id);
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: httpFetch});
  let mode, extra;
  f.stall = (req, res) => {
    if (req.url === '/v2/inbox') {
      if (req.method === 'GET') {
        const box = {messages: f.messages, can_read_other: true};
        if (mode === 'warning') box.cert_warning = {status: 'expired'};
        if (mode === 'alert') box.delivery_alerts = [{id: 'alert'}];
        res.end(JSON.stringify(box));
        return true;
      }
      extra++;
      if (mode === 'rate limited read') { res.writeHead(429); res.end('{}'); return true; }
      if (mode !== 'interrupted read') {
        const held = [...ids, 'later'], other = structuredClone(next);
        if (mode === 'reordered') held.reverse();
        if (mode === 'partial') held.length = 99;
        if (mode === 'too many') held.push(...Array(99).fill('overflow'));
        if (mode === 'duplicate') other.id = ids[0];
        if (mode === 'same sender') other.from_handle = 'alice';
        if (mode === 'missing envelope') delete other.envelope;
        if (mode === 'wrong route') other.to_agent = 'wrong';
        if (mode === 'bad signature') other.envelope = f.messages[0].envelope;
        res.end(JSON.stringify({other, held}));
        return true;
      }
    } else if (req.url === '/v2/identity/carol' && mode === 'interrupted identity') f.lookups.push('carol');
    else return false;
    res.writeHead(200, {'content-length': 500});
    res.write('{"partial":');
    setTimeout(() => req.socket.destroy(), 5);
    return true;
  };
  for (mode of ['warning', 'alert', '429', 'rate limited read', 'interrupted read', 'reordered', 'partial',
    'too many', 'duplicate', 'same sender', 'missing envelope', 'interrupted identity', 'wrong route', 'bad signature', 'ok']) {
    f.fault = mode === '429' ? 429 : 503;
    extra = 0;
    const box = await home.inbox();
    const checked = ['interrupted identity', 'wrong route', 'bad signature', 'ok'].includes(mode);
    assert.equal(extra, ['429', 'warning', 'alert'].includes(mode) ? 0 : 1, mode);
    assert.deepEqual(f.lookups.splice(0), mode === 'interrupted identity' ? ['alice', 'carol', 'carol']
      : checked ? ['alice', 'carol'] : ['alice'], mode);
    assert.deepEqual(box.messages.map(m => m.id), mode === 'ok' ? [tail] : [], mode);
    assert.deepEqual(box.rejected.map(m => m.id), ['wrong route', 'bad signature'].includes(mode) ? [tail] : [], mode);
    assert.deepEqual(box.deferred, mode === 'interrupted identity' ? [...ids, tail, 'later'] : checked ? [...ids, 'later'] : ids, mode);
    if (mode === 'warning') assert.equal(box.cert_warning.status, 'expired');
    if (mode === 'alert') assert.deepEqual(box.delivery_alerts, [{id: 'alert'}]);
    assert.deepEqual(f.acks, []);
  }
});

test('the optional read shares the poll deadline and cancellation never turns into rejection', async t => {
  const f = await fixture(t), controller = new AbortController();
  const messages = Array.from({length: 100}, (_, i) => ({id: String(i), from_handle: 'alice'}));
  const paths = [];
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: async (url, opts) => {
    assert.equal(opts.signal, controller.signal);
    paths.push(opts.method + ' ' + new URL(url).pathname);
    if (opts.method === 'POST') {
      assert.deepEqual(JSON.parse(opts.body), {other_sender: true});
      controller.abort(new Error('deadline'));
      throw Object.assign(new Error('reset'), {code: 'ECONNRESET'});
    }
    if (url.endsWith('/inbox')) return Response.json({messages, can_read_other: true});
    return Response.json({}, {status: 503});
  }});
  await assert.rejects(home.inbox({signal: controller.signal}), /deadline/);
  assert.deepEqual(paths, ['GET /v2/inbox', 'GET /v2/identity/alice', 'POST /v2/inbox']);
  assert.deepEqual(f.state.pins, {});
});

test('an extra receipt cannot evict an already handled reaction hidden behind it', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  Object.assign(opts.env, {AIM_PORT: '0', AIM_AGENTS: 'local', AIM_POLL_MS: '200'});
  const file = name => join(opts.cwd, name);
  const target = {id: 'target', thread: 'local', text: 'item', at: Date.now(), status: 'sent',
    reactions: [{emoji: '👀', from: '@alice/claude', at: Date.now()}]};
  writeFileSync(file('threads.jsonl'), JSON.stringify(target) + '\n');
  f.add('carol');
  for (let i = 1; i < 100; i++) f.messages.push({...f.messages[0], id: 'front' + i});
  const fresh = f.add('alice', {receipt: 'delivered', for: target.id}, 'claude', 'me');
  const replay = f.add('alice', {reaction: {emoji: '👀', for: target.id}}, 'claude', 'me');
  writeFileSync(file('handled.json'), JSON.stringify([replay, ...Array.from({length: 1999}, (_, i) => 'old' + i)]));
  let polls = 0;
  f.stall = (req, res) => {
    if (req.url === '/v2/identity/carol') { res.writeHead(503); res.end('{}'); return true; }
    if (req.url !== '/v2/inbox') return false;
    const rows = f.messages.filter(m => !f.acks.includes(m.id));
    if (req.method === 'POST') {
      const other = rows[100];
      res.end(JSON.stringify({other, held: rows.filter(m => m !== other).map(m => m.id)}));
    } else {
      polls++;
      res.end(JSON.stringify({messages: rows.slice(0, 100), can_read_other: true}));
    }
    return true;
  };
  const child = spawn(process.execPath, [main], opts);
  try {
    const end = Date.now() + 15000;
    while (polls < 4 || !f.acks.includes(fresh)) {
      assert.equal(child.exitCode, null);
      assert.ok(Date.now() < end, 'no progress during full-page outage');
      await sleep(20);
    }
    assert.ok(f.acks.every(id => id === fresh || id === replay));
    assert.equal(f.acks.filter(id => id === fresh).length, 1);
    const saved = JSON.parse(readFileSync(file('handled.json'), 'utf8'));
    assert.equal(saved.length, 2000);
    assert.ok(saved.includes(replay));
    const rows = readFileSync(file('threads.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.filter(r => r.patch?.reactions).length, 0);
    assert.equal(rows.filter(r => r.patch?.status === 'delivered').length, 1);
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  }
});

function blockedPage(f) {
  f.add('alice');
  for (let i = 1; i < 100; i++) f.messages.push({...f.messages[0], id: 'p' + i});
  f.add('carol', {in_reply_to: 'prior', text: 'healthy'});
  const other = f.messages.pop();
  return {page: {messages: f.messages, can_read_other: true}, extra: {other, held: f.messages.map(m => m.id)}};
}

test('a 429 or Retry-After prevents immediate retries even when the directory body breaks', async t => {
  const f = await fixture(t), {page, extra} = blockedPage(f);
  let target, status, interrupted, posts;
  f.stall = (req, res) => {
    if (req.url === '/v2/inbox') {
      if (req.method === 'POST') posts++;
      res.end(JSON.stringify(req.method === 'POST' ? extra : page));
      return true;
    }
    const handle = req.url.split('/').at(-1);
    f.lookups.push(handle);
    if (handle !== target) { res.writeHead(503); res.end('{}'); return true; }
    const headers = status === 503 ? {'retry-after': '60'} : {};
    if (interrupted) {
      res.writeHead(status, {...headers, 'content-length': 500});
      res.write('{"partial":');
      setTimeout(() => req.socket.destroy(), 15);
    } else { res.writeHead(status, headers); res.end('{}'); }
    return true;
  };
  for (const fetchImpl of [httpFetch, fetch]) {
    const home = new Home({relay: f.relay, state: f.state, fetchImpl});
    for (target of ['alice', 'carol']) for (status of [429, 503]) for (interrupted of [true, false]) {
      posts = 0;
      const box = await home.inbox();
      const primary = target === 'alice';
      assert.deepEqual(f.lookups.splice(0), primary ? ['alice'] : ['alice', 'carol']);
      assert.equal(posts, primary ? 0 : 1);
      assert.deepEqual(box.deferred, primary ? extra.held : [...extra.held, extra.other.id]);
      assert.deepEqual(box.rejected, []);
      assert.deepEqual(box.messages, []);
    }
  }
});

test('one-shot releases its lock and abandons a stalled optional read or directory body', {timeout: 30000}, async t => {
  const f = await fixture(t), opts = localHome(t, f), {page, extra} = blockedPage(f);
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, [main, 'once', 'inbox'],
    {...opts, timeout: 6000})).stdout);
  let stage, partial, closed;
  f.fault = 503;
  f.stall = (req, res) => {
    if (req.url === '/v2/inbox' && req.method === 'GET') { res.end(JSON.stringify(page)); return true; }
    if (req.url === '/v2/inbox' && stage !== 'post') { res.end(JSON.stringify(extra)); return true; }
    if (req.url !== '/v2/inbox' && !(stage === 'lookup' && req.url === '/v2/identity/carol')) return false;
    res.once('close', () => closed++);
    if (partial) { res.writeHead(200, {'content-length': 500}); res.write('{"partial":'); }
    return true;
  };
  for (stage of ['post', 'lookup']) for (partial of [false, true]) {
    closed = 0;
    const result = await run();
    assert.equal(result.deferred, 100);
    assert.equal(result.rejected, 0);
    assert.deepEqual(result.replies_to_you, []);
    assert.deepEqual(f.acks, []);
    assert.equal(closed, 1);
    assert.equal(existsSync(join(opts.cwd, 'once.lock')), false);
  }
  stage = null;
  assert.deepEqual((await run()).replies_to_you.map(m => m.id), [extra.other.id]);
  assert.deepEqual(f.acks, [extra.other.id]);
});

test('an interrupted optional lookup retains the first 100, the other sender and skipped replay IDs', async t => {
  const f = await fixture(t), {page, extra} = blockedPage(f);
  const controller = new AbortController();
  let snapshot;
  extra.held.push('skipped-replay');
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: async (url, opts) => {
    if (url.endsWith('/inbox')) return Response.json(opts.method === 'POST' ? extra : page);
    if (url.endsWith('/alice')) return Response.json({}, {status: 503});
    controller.abort(new Error('deadline'));
    return Response.json(f.docs.carol);
  }});
  await assert.rejects(home.inbox({signal: controller.signal, onPage: read => { snapshot = read; }}), /deadline/);
  const box = snapshot();
  assert.deepEqual(box.messages, []);
  assert.deepEqual(box.rejected, []);
  assert.deepEqual(box.deferred, [...page.messages.map(m => m.id), extra.other.id, 'skipped-replay']);
  assert.deepEqual(home.st.pins, {});
});

test('a deadline cannot cross a deferred row or ACK the ID of an unfinished duplicate', async t => {
  const f = await fixture(t);
  const ids = [f.add('alice'), f.add('carol'), f.add('alice'), f.add('alice')];
  for (const scenario of ['deferred', 'duplicate', 'ambiguous']) {
    const controller = new AbortController();
    const messages = structuredClone(f.messages);
    if (scenario === 'duplicate') messages[1].id = ids[0];
    if (scenario === 'ambiguous') { messages[0].id = '1'; messages[1].id = 1; }
    let snapshot, lookups = 0;
    const home = new Home({relay: f.relay, state: structuredClone(f.state), fetchImpl: async url => {
      if (url.endsWith('/inbox')) return Response.json({messages, delivery_alerts: [{id: 'one'}]});
      if (++lookups === 1) return Response.json(f.docs.alice);
      if (scenario === 'deferred' && url.endsWith('/carol')) return Response.json({}, {status: 503});
      controller.abort(new Error('deadline'));
      return Response.json(f.docs.carol);
    }});
    // Ensure the final row needs a fresh directory instead of reusing Alice's first lookup.
    messages[3].from_home = 'other';
    const call = home.inbox({signal: controller.signal, onPage: read => { snapshot = read; }});
    await assert.rejects(call, /deadline/);
    const box = snapshot();
    assert.deepEqual(box.messages.map(m => m.id), scenario === 'deferred' ? [ids[0]] : []);
    assert.deepEqual(box.deferred, scenario === 'deferred' ? ids.slice(1) : messages.map(m => m.id));
    assert.deepEqual(box.delivery_alerts, [{id: 'one'}]);
    assert.deepEqual(box.rejected, []);
  }
});

test('a transport that ignores cancellation cannot keep the daemon waiting for a finished prefix', async t => {
  const f = await fixture(t), opts = localHome(t, f);
  const prefix = f.add('carol', {receipt: 'delivered', for: 'm0'}, 'claude', 'me');
  const pending = f.add('alice', {receipt: 'delivered', for: 'm1'}, 'claude', 'me');
  const inject = join(opts.cwd, 'never.mjs');
  writeFileSync(inject, `
    import {Home} from ${JSON.stringify(new URL('../client/home.mjs', import.meta.url).href)};
    const api = Home.prototype.api;
    Home.prototype.api = function(path, ...args) {
      if (path === '/v2/identity/alice') {
        process.send('stuck');
        return new Promise(() => {});
      }
      return api.call(this, path, ...args);
    };
  `);
  Object.assign(opts.env, {AIM_PORT: '0', AIM_AGENTS: ',', AIM_POLL_MS: '150', NODE_OPTIONS: '--import=' + pathToFileURL(inject).href});
  let polls = 0;
  f.stall = req => { if (req.url === '/v2/inbox') polls++; return false; };
  const child = deadlineDaemon(opts);
  child.once('message', () => child.send('expire'));
  try {
    const end = Date.now() + 10000;
    while (polls < 2 || !f.acks.length) {
      assert.equal(child.exitCode, null);
      assert.ok(Date.now() < end, 'daemon waited for an unresponsive transport');
      await sleep(15);
    }
    assert.deepEqual(f.acks, [prefix]);
    assert.ok(!JSON.parse(readFileSync(join(opts.cwd, 'handled.json'))).includes(pending));
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  }
});

function batchRelay(f) {
  f.add('carol');
  for (let i = 1; i < 100; i++) f.messages.push({...f.messages[0], id: 'front' + i});
  const messages = f.messages.slice();
  const b = {messages, polls: 0, posts: 0};
  f.stall = (req, res) => {
    if (b.interrupt?.(req, res)) return true;
    if (req.url === '/v2/identity/carol' || req.url === '/v2/identity/bob') {
      res.writeHead(503);
      res.end('{}');
    } else if (req.url !== '/v2/inbox') return false;
    else if (req.method === 'POST') {
      b.posts++;
      const rows = f.messages.filter(m => !f.acks.includes(m.id));
      const others = rows.filter(m => m.from_handle === 'alice').slice(0, 20).map(m => ({...m, created_at: 1}));
      const body = {ids: rows.map(m => m.id), others: structuredClone(others)};
      b.mutate?.(body);
      res.end(JSON.stringify(body));
    } else {
      b.polls++;
      res.end(JSON.stringify({messages, can_read_batch: true, ...b.flags}));
    }
    return true;
  };
  return b;
}

test('a second outage on row 100 can extend only a complete ordered snapshot with one verified sender', async t => {
  const f = await fixture(t), b = batchRelay(f);
  b.messages[99].from_handle = 'bob';
  const ids = b.messages.map(m => m.id);
  const first = f.add('alice');
  f.messages.push({...b.messages[0], id: 'held'});
  const second = f.add('alice');
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: httpFetch});
  const invalid = [
    s => s.ids.reverse(), s => s.ids.push(first), s => s.ids.pop(), s => s.others.reverse(),
    s => s.others[0].created_at++, s => s.others[0].id = ids[0], s => s.others[0].from_handle = 'bob',
    s => s.others[1].from_handle = 'david', s => delete s.others[1].envelope, s => s.others[1] = null,
    s => s.others[0].envelope.ct = '💬'.repeat(17000),
    s => s.others = Array.from({length: 21}, () => s.others[0]),
    s => s.ids.push(...Array.from({length: 98}, (_, i) => 'overflow' + i))
  ];
  for (b.mutate of invalid) {
    const box = await home.inbox();
    assert.deepEqual(box.messages, []);
    assert.deepEqual(box.rejected, []);
    assert.deepEqual(box.deferred, ids);
    assert.deepEqual(f.lookups, []);
  }
  assert.equal(b.posts, invalid.length);
  b.mutate = s => { s.others[1].to_agent = 'wrong'; };
  const checked = await home.inbox();
  assert.deepEqual(checked.messages.map(m => m.id), [first]);
  assert.deepEqual(checked.rejected.map(m => [m.id, m.error]), [[second, 'routing mismatch']]);
  assert.deepEqual(checked.deferred, [...ids, 'held']);
  assert.deepEqual(f.lookups.splice(0), ['alice']);
  b.mutate = null;
  for (b.flags of [{delivery_alerts: [{id: 'once'}]}, {cert_warning: {status: 'expired'}}]) {
    const box = await home.inbox();
    assert.deepEqual(box.deferred, ids);
    assert.deepEqual(box.delivery_alerts, b.flags.delivery_alerts ?? []);
    assert.deepEqual(box.cert_warning, b.flags.cert_warning ?? null);
  }
  assert.equal(b.posts, invalid.length + 1);
  assert.deepEqual(f.acks, []);
});

test('a batch cannot add lookups after a stale directory or apply a suffix after timeout', async t => {
  const f = await fixture(t), b = batchRelay(f), ids = b.messages.map(m => m.id);
  const fresh = f.add('alice'), delayed = f.add('alice'), tail = f.add('alice');
  f.messages.push({...b.messages[0], id: 'held'});
  const home = new Home({relay: f.relay, state: f.state, fetchImpl: httpFetch});
  let clock = 0, checks = 0, controller, snapshot;
  t.mock.method(performance, 'now', () => clock);
  const check = home.pins.check.bind(home.pins);
  t.mock.method(home.pins, 'check', (...args) => {
    if (++checks === 2) {
      clock += 201;
      controller?.abort(new Error('poll deadline'));
    }
    return check(...args);
  });
  const first = await home.inbox();
  assert.deepEqual(first.messages.map(m => m.id), [fresh]);
  assert.deepEqual(first.deferred, [...ids, delayed, tail, 'held']);
  assert.deepEqual(first.rejected, []);
  assert.deepEqual(f.lookups.splice(0), ['alice']);
  checks = 0;
  controller = new AbortController();
  await assert.rejects(home.inbox({signal: controller.signal, onPage: read => { snapshot = read; }}), /poll deadline/);
  const partial = snapshot();
  assert.deepEqual(partial.messages, []);
  assert.deepEqual(partial.rejected, []);
  assert.deepEqual(partial.deferred, [...ids, fresh, delayed, tail, 'held']);
  assert.deepEqual(f.acks, []);
});

test('interrupted batch responses and directory backoff leave all unprocessed rows available', async t => {
  const f = await fixture(t), b = batchRelay(f), ids = b.messages.map(m => m.id);
  const extra = [f.add('alice'), f.add('alice')];
  for (const fetchImpl of [httpFetch, fetch]) {
    const home = new Home({relay: f.relay, state: f.state, fetchImpl});
    for (const path of ['/v2/inbox', '/v2/identity/alice']) {
      let calls = 0;
      b.interrupt = (req, res) => {
        if (req.url !== path || (req.method === 'GET' && path === '/v2/inbox')) return false;
        calls++;
        res.writeHead(path === '/v2/inbox' ? 200 : 429, {'content-length': 1000});
        res.write('{"partial":');
        setTimeout(() => req.socket.destroy(), 10);
        return true;
      };
      const lost = await home.inbox();
      assert.deepEqual(lost.messages, []);
      assert.deepEqual(lost.rejected, []);
      assert.deepEqual(lost.deferred, path === '/v2/inbox' ? ids : [...ids, ...extra]);
      assert.equal(calls, 1);
      assert.deepEqual(f.acks, []);
    }
    b.interrupt = null;
    assert.deepEqual((await home.inbox()).messages.map(m => m.id), extra);
  }
});

test('one-shot keeps simultaneous waiting rows and ACKs a verified reply once during a batch outage', async t => {
  const f = await fixture(t), b = batchRelay(f), opts = localHome(t, f);
  const first = f.add('alice', {text: 'first'}), reply = f.add('alice', {in_reply_to: 'prior', text: 'reply'});
  const last = f.add('alice', {text: 'last'});
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, [main, 'once', 'inbox'],
    {...opts, timeout: 8000})).stdout);
  for (const poll of [1, 2]) {
    const box = await run();
    assert.deepEqual(box.waiting.map(m => m.id), [first, last]);
    assert.deepEqual(box.replies_to_you.map(m => m.id), poll === 1 ? [reply] : []);
    assert.equal(box.deferred, 100);
    assert.equal(box.rejected, 0);
    assert.deepEqual(f.acks, [reply]);
    assert.equal(existsSync(join(opts.cwd, 'once.lock')), false);
  }
  assert.equal(b.posts, 2);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(opts.cwd, 'once-pending.json')))), [first, last]);
});

test('a full history protects late and hidden batch replays without ACKing busy or deferred rows', async t => {
  const f = await fixture(t), b = batchRelay(f), opts = localHome(t, f);
  Object.assign(opts.env, {AIM_PORT: '0', AIM_AGENTS: 'local', AIM_POLL_MS: '200'});
  const file = name => join(opts.cwd, name);
  const targets = Array.from({length: 17}, (_, i) => ({id: 'm' + i, thread: 'local', text: 'item', at: Date.now(), status: 'sent'}));
  targets[0].reactions = [{emoji: '👀', from: '@alice/claude', at: Date.now()}];
  writeFileSync(file('threads.jsonl'), targets.map(m => JSON.stringify(m)).join('\n') + '\n');
  const fresh = targets.map(row => f.add('alice', {receipt: 'delivered', for: row.id}, 'claude', 'me'));
  const busy = f.add('alice', {text: 'waiting', attachment: {blob: 'paused'}}, 'claude', 'local');
  const reaction = f.add('alice', {reaction: {emoji: '👀', for: 'm0'}}, 'claude', 'me');
  const job = f.add('alice', {text: 'already done'}, 'claude', 'local');
  const hidden = f.add('carol', {text: 'still unavailable'}, 'claude', 'local');
  writeFileSync(file('handled.json'), JSON.stringify([reaction, job, hidden, ...Array.from({length: 1997}, (_, i) => 'old' + i)]));
  let attempts = 0;
  b.interrupt = req => {
    if (req.url !== '/v2/blob/paused') return false;
    attempts++;
    return true; // Hold the attachment open until the test daemon stops.
  };
  const child = spawn(process.execPath, [main], opts);
  try {
    const end = Date.now() + 15000;
    while (b.posts < 4 || !fresh.every(id => f.acks.includes(id)) || !attempts) {
      assert.equal(child.exitCode, null);
      assert.ok(Date.now() < end, 'batch did not progress through repeated polls');
      await sleep(20);
    }
    assert.equal(attempts, 1);
    assert.deepEqual(f.acks.filter(id => id !== reaction && id !== job).sort(), fresh.slice().sort());
    const saved = JSON.parse(readFileSync(file('handled.json')));
    assert.equal(saved.length, 2000);
    assert.ok([reaction, job, hidden, ...fresh].every(id => saved.includes(id)));
    assert.equal(saved.includes(busy), false);
    const rows = readFileSync(file('threads.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.some(row => row.patch?.reactions || row.id === job), false);
    assert.deepEqual(rows.filter(row => row.patch?.status === 'delivered' && row.id !== busy).map(row => row.id),
      targets.map(m => m.id));
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  }
});
