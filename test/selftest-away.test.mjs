// While nobody is at the Mac, local self-tests skip agents whose last self-test passed; failed or never-tested agents keep the
// normal cadence. Skipped agents are re-tested soon after the user returns, without a second test at the next regular slot.
// Real home/daemon.mjs against a local mock relay; fake security/agent CLIs on PATH; the daemon's absolute /usr/sbin/ioreg
// call is redirected (via a --import preload) to a fake ioreg on PATH whose idle time the test controls. Never real agents/Keychain/relay.
// The last tests run the daemon's scheduler code under a fake clock (vm), so they take no real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync} from 'node:fs';
import {createHash, randomBytes} from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay, setImmediate as nextTurn} from 'node:timers/promises';
import * as A from '../client/aim.mjs';

const AGENTS = ['claude', 'codex', 'opencode', 'agy'];
const DAEMON = fileURLToPath(new URL('../home/daemon.mjs', import.meta.url));

async function mockRelay() {
  await A.ready;
  const identity = A.newIdentity(), handle = 'st_' + randomBytes(3).toString('hex'), device = A.newDevice(), homeId = 'h_mac', token = 'ht_mac';
  const cert = A.certify(identity, {handle, home_id: homeId, sign_key: device.sign_pub, box_key: device.box_pub, agents: AGENTS}, 86400, Math.floor(Date.now() / 1000));
  const queue = [], acked = new Set(), sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname, chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {}
    const json = (code, o) => { res.writeHead(code, {'content-type': 'application/json'}); res.end(JSON.stringify(o)); };
    const mine = String(req.headers.authorization || '') === 'Bearer ' + token;
    if (p === `/v2/identity/${handle}`) return json(200, {handle, identity_key: identity.pub, homes: [{home_id: homeId, cert}]});
    if (p.startsWith('/v2/identity/')) return json(404, {error: 'No such handle'});
    if (p === '/v2/homes') return json(200, {homes: [{home_id: homeId, agents: AGENTS, last_seen: Math.floor(Date.now() / 1000), on_demand: false, cert}]});
    if (p === '/v2/friends') return json(200, {friends: []});
    if (p === '/v2/send') {
      if (!mine) return json(401, {error: 'unauthorized'});
      for (const cp of body.copies || []) if (cp.to_home === homeId) queue.push({id: body.id, from_handle: handle, from_home: homeId, to_agent: body.to_agent, envelope: cp.envelope});
      for (const s of sockets) try { s.write(Buffer.from([0x81, 4, ...Buffer.from('wake')])); } catch {}
      return json(200, {ok: true, id: body.id, status: 'accepted'});
    }
    if (p === '/v2/inbox') return mine ? json(200, {messages: queue.filter((m) => !acked.has(m.id)).slice(0, 100), cert_warning: null, delivery_alerts: []}) : json(401, {});
    if (p === '/v2/ack') { for (const id of body.ids || []) acked.add(id); return json(200, {ok: true}); }
    if (p === '/v2/task/list') return json(200, {tasks: []});
    if (p === '/v2/chan/get') return json(200, {msgs: []});
    return json(200, {ok: true});
  });
  server.on('upgrade', (req, sock) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.on('data', () => {}); sock.on('error', () => {}); sockets.add(sock); sock.on('close', () => sockets.delete(sock));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {url: `http://127.0.0.1:${server.address().port}`, account: {handle, identity, account_token: 'acct', home: {handle, home_id: homeId, home_token: token, agents: AGENTS, device, pins: {}}},
    close: () => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close(); }};
}

// Boots the daemon. idle(v): v seconds of HID idle; null makes ioreg print nothing (parsed as null, like a Mac without the key).
async function boot(t, env = {}) {
  const relay = await mockRelay();
  // One teardown hook with a fixed order (separate hooks let rmSync run, and fail, while the daemon was still alive): kill the daemon
  // and wait for its exit so nothing is still writing into tmp, then close the relay, then remove tmp with retries.
  let tmp = null, child = null;
  t.after(async () => {
    try { if (child?.pid && child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; } }
    finally { relay.close(); if (tmp) rmSync(tmp, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); }
  });
  tmp = mkdtempSync(path.join(os.tmpdir(), 'mim-st-away-'));
  const BIN = path.join(tmp, 'bin'), DIR = path.join(tmp, 'aim'), HOME = path.join(tmp, 'home'), IDLE = path.join(tmp, 'idle'), CALLS = path.join(tmp, 'calls.jsonl');
  for (const d of [BIN, DIR, HOME]) mkdirSync(d, {recursive: true, mode: 0o700});
  const KC = path.join(tmp, 'kc.json');
  writeFileSync(KC, JSON.stringify({...relay.account, api_token: 'local'}));
  const sh = (name, body) => { writeFileSync(path.join(BIN, name), '#!/bin/sh\n' + body + '\n'); chmodSync(path.join(BIN, name), 0o755); };
  // File-backed `security` for the one account the daemon uses (AIM_KEY_NS=fixture); everything else is "not found".
  sh('security', `case "$1" in\n find-generic-password) [ "$5" = fixture ] && cat "${KC}" && exit 0; exit 44;;\n add-generic-password) [ "$6" = fixture ] && printf '%s' "$8" > "${KC}"; exit 0;;\n *) exit 0;;\nesac`);
  sh('ioreg', `v=$(cat "${IDLE}")\n[ -n "$v" ] && echo "  |   \\"HIDIdleTime\\" = \${v}000000000"\nexit 0`);
  sh('pmset', `echo "Now drawing from 'AC Power'"`);
  sh('pgrep', 'exit 1');
  for (const f of ['git', 'osascript', 'open', 'caffeinate', 'tmux', 'terminal-notifier', 'afplay', 'say']) sh(f, 'exit 0');
  // Fake agent CLIs: answer the last "number N" in the prompt and log each LLM call with its kind.
  const agent = `#!/usr/bin/env node
const fs=require('fs'),path=require('path'),name=path.basename(process.argv[1]),args=process.argv.slice(2);
if(args[0]==='--version'||args[0]==='-v'){console.log(name+' 9.9.9-fake');process.exit(0);}
let stdin='';if(name==='claude'){try{stdin=fs.readFileSync(0,'utf8');}catch{}}
const all=args.join(' ')+'\\n'+stdin,nums=[...all.matchAll(/number (\\d+)/g)].map(m=>m[1]),n=nums.length?nums[nums.length-1]:'ok';
fs.appendFileSync(${JSON.stringify(CALLS)},JSON.stringify({t:Date.now(),name,kind:/AIM self-test/.test(all)?'selftest':/health check/.test(all)?'canary':'message'})+'\\n');
if(name==='claude')console.log(JSON.stringify({is_error:false,result:n,session_id:'11111111-1111-4111-8111-111111111111',usage:{input_tokens:1,output_tokens:1}}));
else if(name==='codex'){const i=args.indexOf('-o');if(i>=0)fs.writeFileSync(args[i+1],n);}
else if(name==='opencode'){console.log(JSON.stringify({type:'text',sessionID:'ses_fake',part:{text:n}}));console.log(JSON.stringify({type:'step_finish',part:{tokens:{input:1,output:1},cost:0}}));}
else console.log(JSON.stringify({status:'SUCCESS',response:n,conversation_id:'conv_fake'}));
`;
  for (const a of AGENTS) { writeFileSync(path.join(BIN, a), agent); chmodSync(path.join(BIN, a), 0o755); }
  writeFileSync(path.join(BIN, 'package.json'), '{"type":"commonjs"}');// the fake agents are CommonJS scripts
  const PRE = path.join(tmp, 'preload.mjs');
  writeFileSync(PRE, `import {createRequire,syncBuiltinESMExports} from 'node:module';const cp=createRequire(import.meta.url)('node:child_process');
for(const fn of ['execFile','execFileSync','spawn','spawnSync']){const o=cp[fn];cp[fn]=function(f,...r){f=String(f);return o.call(this,f==='/usr/sbin/ioreg'||f==='/usr/bin/pmset'?${JSON.stringify(BIN)}+'/'+f.split('/').pop():f,...r);};}
syncBuiltinESMExports();`);
  // env.recs seeds selftest.jsonl; records 30 s old put the first scheduled slot 40 s after boot (60 s interval).
  if (env.recs) writeFileSync(path.join(DIR, 'selftest.jsonl'), env.recs.map((r) => JSON.stringify({at: Date.now() - 30000, remote: false, ...r})).join('\n') + '\n');
  writeFileSync(path.join(DIR, 'onboarded.json'), JSON.stringify({at: Date.now()}));
  const idle = (v) => writeFileSync(IDLE, v == null ? '' : String(v));
  idle('IDLE' in env ? env.IDLE : 7200);
  const port = 47100 + Math.floor(Math.random() * 800);
  child = spawn(process.execPath, ['--import', PRE, DAEMON], {cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: `${BIN}:/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}`, HOME, TMPDIR: os.tmpdir(), AIM_HOME_DIR: DIR, AIM_KEY_NS: 'fixture', AIM_PORT: String(port), AIM_RELAY: relay.url,
    AIM_AGENTS: AGENTS.join(','), AIM_NO_UPDATE: '1', AIM_NO_MCP_AUTOCONFIG: '1', AIM_NO_TRACK: '1', AIM_NO_RELAUNCH: '1', AIM_PROJECTS_IDLE_SYNC: '0', AIM_SELFTEST_MS: '60000', ...env.vars}});
  let stderr = ''; child.stderr.on('data', (d) => { stderr += d; });
  const api = async (p, body) => (await fetch(`http://127.0.0.1:${port}${p}`, {method: body ? 'POST' : 'GET', headers: {'x-aim-token': 'local', 'content-type': 'application/json'}, body: body ? JSON.stringify(body) : undefined})).json();
  const T0 = Date.now();
  for (let up = false; !up;) { assert.ok(Date.now() - T0 < 15000 && child.exitCode === null, 'daemon did not start: ' + stderr.slice(-800)); try { up = !!(await api('/api/status')); } catch { await delay(100); } }
  const lines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return {T0, api, idle, calls: () => lines(CALLS), recs: () => lines(path.join(DIR, 'selftest.jsonl'))};
}
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await delay(250); } assert.fail('timed out waiting for ' + what); };
const realTests = (d, since) => d.recs().filter((r) => !r.live_skip && r.at >= since);
const stCalls = (d, since) => d.calls().filter((c) => c.kind === 'selftest' && c.t >= since);

test('away: healthy agents are not woken (live_skip still recorded); forced tests still run; return re-tests them once, without a second run at the next slot', {timeout: 150000}, async (t) => {
  const d = await boot(t);
  // A real message makes claude "alive", so the first slot (40 s after boot) writes a live_skip record for it.
  await delay(Math.max(0, d.T0 + 22000 - Date.now()));
  await d.api('/api/send', {from: 'me', targets: ['claude'], text: 'hello, a real message'});
  await until(() => d.calls().some((c) => c.kind === 'message' && c.name === 'claude'), 15000, 'claude to answer the real message');
  // Forced (POST /api/selftest) runs every local agent even while away; afterwards all four are known healthy.
  const tf = Date.now(); await d.api('/api/selftest', {});
  assert.deepEqual(realTests(d, tf).map((r) => [r.agent, r.ok]).sort(), AGENTS.map((a) => [a, true]).sort(), 'forced test runs all agents while away');
  const tSlot = Date.now();
  await until(() => d.recs().some((r) => r.live_skip && r.agent === 'claude' && r.at >= tSlot), 35000, 'the first scheduled slot (claude live_skip)');
  await delay(3000);
  assert.deepEqual(stCalls(d, tSlot), [], 'away slot must not wake a healthy local agent');
  assert.deepEqual(realTests(d, tSlot), [], 'away skip writes no record');
  // The user comes back: the skipped agents are re-tested by the return watch (here every 30 s = AIM_SELFTEST_MS/2), before the next slot.
  const tRet = Date.now(); d.idle(0);
  await until(() => ['codex', 'opencode', 'agy'].every((a) => realTests(d, tRet).some((r) => r.agent === a && r.ok)), 40000, 'a self-test after return');
  const lat = Math.max(...realTests(d, tRet).map((r) => r.at)) - tRet;
  assert.ok(lat <= 36000, `return test latency ${lat} ms`);
  // The next regular slot (claude is no longer "alive", so it gets a real test) must not repeat the return tests seconds later.
  await until(() => realTests(d, tRet).some((r) => r.agent === 'claude'), 45000, 'the next regular slot');
  await delay(2000);
  for (const a of AGENTS) {
    const at = realTests(d, tRet).filter((r) => r.agent === a).map((r) => r.at);
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] > 15000, `${a} tested twice ${at[i] - at[i - 1]} ms apart after return`);
  }
});

test('away: failed agents keep the normal cadence, so setup recovers and the first hello works without waiting for a return', {timeout: 90000}, async (t) => {
  // Every agent's last self-test failed (a transient outage); the CLIs work again; nobody is at the Mac.
  const d = await boot(t, {recs: AGENTS.map((agent) => ({agent, ok: false, reason: 'fixture outage'}))});
  assert.deepEqual((await d.api('/api/onboarding')).agents.filter((a) => a.where === 'mac' && a.connected), []);
  assert.equal((await d.api('/api/status')).health.level, 'down');
  await until(() => AGENTS.every((a) => realTests(d, d.T0).some((r) => r.agent === a && r.ok)), 60000, 'the first slot to re-test the failed agents while away');
  assert.equal(stCalls(d, d.T0).length, AGENTS.length, 'one self-test per agent');
  const o = await d.api('/api/onboarding'), s = await d.api('/api/status');
  assert.deepEqual(o.agents.filter((a) => a.where === 'mac' && a.connected).map((a) => a.name).sort(), [...AGENTS].sort());
  assert.notEqual(s.health.level, 'down');
  const hi = await d.api('/api/onboarding/hello', {});
  assert.equal(hi.ok, true, 'hello after recovery: ' + JSON.stringify(hi));
});

test('null idle (ioreg prints nothing, like non-macOS) never skips healthy agents', {timeout: 90000}, async (t) => {
  const d = await boot(t, {IDLE: null, recs: AGENTS.map((agent) => ({agent, ok: true}))});
  await until(() => AGENTS.every((a) => realTests(d, d.T0).some((r) => r.agent === a && r.ok)), 60000, 'null-idle slot to test every agent');
});

test('AIM_SELFTEST_WHILE_AWAY=1 restores self-tests while away', {timeout: 90000}, async (t) => {
  const d = await boot(t, {vars: {AIM_SELFTEST_WHILE_AWAY: '1'}, recs: AGENTS.map((agent) => ({agent, ok: true}))});
  await until(() => AGENTS.every((a) => realTests(d, d.T0).some((r) => r.agent === a && r.ok)), 60000, 'opt-out slot to test every agent');
  assert.equal(stCalls(d, d.T0).length, AGENTS.length);
});

// --- Fake clock: run the daemon's own scheduler code (from `let stRunning=false` to `setInterval(refreshTasks`) in a vm with a
// virtual timeline, fake idle samples and a fake selfTestOne. Default 30 min interval; no processes, sockets or real waiting. ---
const DAY = 86400, ORIGIN = 1750000000000, SIM = ['alpha', 'beta', 'gamma', 'delta'];
async function simulate({duration = DAY, back = Infinity, seed = 'healthy', alphaBadUntil = 0, remoteDelay = 0, localDelay = 0, proactive = false, force = null, env = {}} = {}) {
  const code = readFileSync(DAEMON, 'utf8');
  const slice = code.slice(code.indexOf('function healthSummary()'), code.indexOf('async function selfTestOne(')) + '\n' + code.slice(code.indexOf('let stRunning=false'), code.indexOf('setInterval(refreshTasks,60000)'));
  assert.ok(slice.includes('function selfTestAll('), 'scheduler slice not found');
  let now = 0, probes = 0; const timers = [], recs = [], calls = [], stState = {};
  const later = (fn, ms, every = 0) => { const tm = {at: now + ms, fn, every, unref: () => tm}; timers.push(tm); return tm; };
  // seed: 'healthy' = every agent passed, 'alpha-failed' = alpha failed and the others passed, null = never tested. 1760 s old -> first slot at 40 s.
  if (seed) for (const a of SIM) { const ok = !(seed === 'alpha-failed' && a === 'alpha'); recs.push({agent: a, at: ORIGIN - 1760000, ok, remote: false}); stState[a] = ok; }
  const ctx = vm.createContext({process: {env: {AIM_SELFTEST: '1', ...env}}, adapters: Object.fromEntries(SIM.map((a) => [a, {}])), sec: {account_token: 'x', home: {home_id: 'here'}},
    Date: {now: () => ORIGIN + now}, setTimeout: later, setInterval: (fn, ms) => later(fn, ms, ms), dayKey: (ms) => Math.floor(ms / 864e5), asks: {},
    stRecs: recs, STEVERY: 1800000, stState, onDemandAgents: () => new Set(), cooldowns: new Map(), lastAlive: new Map(), pushStRec: (r) => recs.push(r),
    status: {agents: {}, homes: remoteDelay ? [{home_id: 'other', agents: ['remote']}] : []},
    getSystemIdleSecondsAsync: async () => { probes++; return now < back * 1000 ? 7200 + now / 1000 : Math.min(10, (now - back * 1000) / 1000); },
    selfTestOne: async (agent, remote) => {
      calls.push({s: now / 1000, agent, remote});
      if (remote && remoteDelay) await new Promise((res) => later(res, remoteDelay * 1000));
      if (!remote && localDelay && now >= back * 1000) await new Promise((res) => later(res, localDelay * 1000));// slow answers after the return
      const ok = !(agent === 'alpha' && now < alphaBadUntil * 1000);
      recs.push({at: ORIGIN + now, agent, ok, remote}); stState[agent] = ok;
    }});
  vm.runInContext(slice, ctx);
  if (proactive) later(() => (ctx.stIdle || ctx.getSystemIdleSecondsAsync)(), 60300, 60000);// proactiveTick's existing 60 s idle sample (project idle sync)
  if (force != null) later(() => ctx.selfTestAll({force: true}), force * 1000);
  const health = [];
  for (let i = 0; i < 20000; i++) {
    timers.sort((x, y) => x.at - y.at);
    if (!timers.length || timers[0].at > duration * 1000) break;
    const tm = timers.shift(); now = tm.at;
    if (tm.every) later(tm.fn, tm.every, tm.every);
    tm.fn(); await nextTurn(); await nextTurn();
  }
  const local = calls.filter((c) => !c.remote);
  return {probes, local, remote: calls.filter((c) => c.remote), recs: recs.filter((r) => r.at > ORIGIN), health: ctx.healthSummary(), of: (a) => local.filter((c) => c.agent === a).map((c) => c.s)};
}
const minGap = (r) => Math.min(...SIM.flatMap((a) => r.of(a).slice(1).map((s, i) => s - r.of(a)[i])));
const callSet = (r) => new Set(r.local.concat(r.remote).map((c) => c.agent + '@' + c.s));

test('fake clock: healthy agents are not woken during a 24 h absence; idle probes stay bounded', async () => {
  const away = await simulate();
  assert.equal(away.local.length, 0, 'no local self-test while away (main: 192)');
  assert.ok(away.probes <= 1010, `${away.probes} idle probes/day with no other idle sampler (4c22470: 2,927)`);
  const shared = await simulate({proactive: true});
  assert.equal(shared.local.length, 0);
  assert.ok(shared.probes - 1439 <= 48, `${shared.probes - 1439} probes/day beyond proactiveTick's own 1,439`);
  const never = await simulate({seed: null});
  assert.deepEqual(never.local.map((c) => c.s), [40, 40, 40, 40], 'never-tested agents are tested at the first slot, then skipped once healthy');
});

test('fake clock: a failed agent keeps the normal cadence while away and recovers like main', async () => {
  const broken = await simulate({seed: 'alpha-failed', alphaBadUntil: Infinity});
  assert.equal(broken.of('alpha').length, 48, 'still-failing agent: 48 checks/day, as on main');
  assert.equal(broken.local.length, 48, 'healthy agents stay skipped');
  const fixed = await simulate({seed: 'alpha-failed', alphaBadUntil: 5000});
  assert.equal(fixed.recs.find((r) => r.agent === 'alpha' && r.ok).at - ORIGIN, 5440 * 1000, 'recovers at the first slot after the fix (main: 5440 s)');
  assert.equal(fixed.of('alpha').length, 4, 'then skipped while away like any healthy agent');
  assert.notEqual(fixed.health.level, 'down');
});

test('fake clock: a return right before a slot gives one check per agent; the active cadence is unchanged', async () => {
  for (const [back, proactive] of [[1700, false], [1790, true], [1829, false], [1845, false]]) {
    const r = await simulate({duration: 3700, back, proactive});
    const soon = r.local.filter((c) => c.s >= back && c.s < back + 900);
    assert.equal(soon.length, 4, `back at ${back}: ${JSON.stringify(soon)}`);
    assert.ok(minGap(r) >= 900, `back at ${back}: same agent tested ${minGap(r)} s apart`);
    assert.ok(soon[0].s - back <= 91, `back at ${back}: first check ${soon[0].s - back} s after return`);
    assert.ok(r.recs.every((x) => callSet(r).has(x.agent + '@' + (x.at - ORIGIN) / 1000)), 'every record comes from a real call (nothing inferred)');
  }
  const active = await simulate({back: 0});
  assert.deepEqual(active.of('alpha'), Array.from({length: 48}, (_, i) => 40 + 1800 * i), 'active day: every slot, as on main');
  assert.equal(active.local.length, 192);
  const forced = await simulate({duration: 900, force: 121});
  assert.deepEqual(forced.local.map((c) => c.s), [121, 121, 121, 121], 'forced test runs every agent while away');
  const optout = await simulate({env: {AIM_SELFTEST_WHILE_AWAY: '1'}});
  assert.equal(optout.local.length, 192, 'opt-out restores every slot');
});

test('fake clock: a slot that lands during a slow return run is caught up once when it ends, without a second burst', async () => {
  // alpha failed (fixed from 50 s); the others passed and are away-skipped. Back at 1,700; the return run tests beta, gamma and delta.
  for (const localDelay of [0, 60, 91, 120, 239]) {
    const r = await simulate({duration: 4700, back: 1700, seed: 'alpha-failed', alphaBadUntil: 50, localDelay});
    const start = r.local.find((c) => c.s >= 1700).s, retEnd = start + 3 * localDelay;
    assert.equal(r.of('alpha').find((s) => s >= 1700), Math.max(1840, retEnd),
      `delay ${localDelay}: alpha re-tested at the 1,840 slot or right after the return run (${retEnd} s), not at 3,640 (ca28612)`);
    assert.ok(r.recs.some((x) => x.agent === 'alpha' && x.ok && x.at - ORIGIN < 3640e3), `delay ${localDelay}: alpha recovered before the 3,640 slot`);
    for (const a of SIM) assert.equal(r.of(a).filter((s) => s >= 1700 && s < 3640).length, 1, `delay ${localDelay}: ${a} tested once between return and the 3,640 slot (no second burst)`);
    assert.deepEqual(r.local.filter((c) => c.s >= 3640).map((c) => c.agent), SIM, `delay ${localDelay}: the 3,640 slot is the normal one`);
  }
});

test('fake clock: a remote self-test already running delays the return check until it finishes (documented limit)', async () => {
  const r = await simulate({duration: 1000, back: 51, remoteDelay: 180});
  assert.equal(r.remote.length, 1);
  assert.deepEqual(r.local.map((c) => c.s), [220, 220, 220, 220], 'return run starts as soon as the in-flight remote test (40 s + 180 s) ends');
});
