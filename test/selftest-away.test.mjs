// Local self-tests don't wake agents while nobody is at the Mac, and re-run within ~30 s of the user's return.
// Real home/daemon.mjs against a local mock relay; fake security/agent CLIs on PATH; the daemon's absolute /usr/sbin/ioreg
// call is redirected (via a --import preload) to a fake ioreg on PATH whose idle time the test controls. Never real agents/Keychain/relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync} from 'node:fs';
import {createHash, randomBytes} from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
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
  const relay = await mockRelay(); t.after(relay.close);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mim-st-away-')); t.after(() => rmSync(tmp, {recursive: true, force: true}));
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
  writeFileSync(path.join(DIR, 'onboarded.json'), JSON.stringify({at: Date.now()}));
  const idle = (v) => writeFileSync(IDLE, v == null ? '' : String(v));
  idle(env.IDLE ?? 7200);
  const port = 47100 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, ['--import', PRE, DAEMON], {cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: `${BIN}:/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}`, HOME, TMPDIR: os.tmpdir(), AIM_HOME_DIR: DIR, AIM_KEY_NS: 'fixture', AIM_PORT: String(port), AIM_RELAY: relay.url,
    AIM_AGENTS: AGENTS.join(','), AIM_NO_UPDATE: '1', AIM_NO_MCP_AUTOCONFIG: '1', AIM_NO_TRACK: '1', AIM_NO_RELAUNCH: '1', AIM_PROJECTS_IDLE_SYNC: '0', AIM_SELFTEST_MS: '60000', ...env.vars}});
  let stderr = ''; child.stderr.on('data', (d) => { stderr += d; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const e = once(child, 'exit'); child.kill('SIGKILL'); await e; } });
  const api = async (p, body) => (await fetch(`http://127.0.0.1:${port}${p}`, {method: body ? 'POST' : 'GET', headers: {'x-aim-token': 'local', 'content-type': 'application/json'}, body: body ? JSON.stringify(body) : undefined})).json();
  const T0 = Date.now();
  for (let up = false; !up;) { assert.ok(Date.now() - T0 < 15000 && child.exitCode === null, 'daemon did not start: ' + stderr.slice(-800)); try { up = !!(await api('/api/status')); } catch { await delay(100); } }
  const lines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return {T0, api, idle, calls: () => lines(CALLS), recs: () => lines(path.join(DIR, 'selftest.jsonl'))};
}
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await delay(250); } assert.fail('timed out waiting for ' + what); };
const realTests = (d, since) => d.recs().filter((r) => !r.live_skip && r.at >= since);
const stCalls = (d, since) => d.calls().filter((c) => c.kind === 'selftest' && c.t >= since);

test('away: no local self-test wakes (live_skip still recorded); forced tests still run; a test lands within ~30 s of return; null idle never skips', {timeout: 170000}, async (t) => {
  const d = await boot(t);
  // A real message makes claude "alive", so the first slot (40 s after boot) writes a live_skip record for it.
  await delay(Math.max(0, d.T0 + 22000 - Date.now()));
  await d.api('/api/send', {from: 'me', targets: ['claude'], text: 'hello, a real message'});
  await until(() => d.calls().some((c) => c.kind === 'message' && c.name === 'claude'), 15000, 'claude to answer the real message');
  // Forced (POST /api/selftest) runs every local agent even while away.
  const tf = Date.now(); await d.api('/api/selftest', {});
  assert.deepEqual(realTests(d, tf).map((r) => [r.agent, r.ok]).sort(), AGENTS.map((a) => [a, true]).sort(), 'forced test runs all agents while away');
  const tSlot = Date.now();
  await until(() => d.recs().some((r) => r.live_skip && r.agent === 'claude' && r.at >= tSlot), 35000, 'the first scheduled slot (claude live_skip)');
  await delay(3000);
  assert.deepEqual(stCalls(d, tSlot), [], 'away slot must not wake any local agent');
  assert.deepEqual(realTests(d, tSlot), [], 'away skip writes no record');
  // The user comes back: a fresh self-test should land within ~30 s, well before the next 60 s slot.
  const tRet = Date.now(); d.idle(0);
  await until(() => ['codex', 'opencode', 'agy'].every((a) => realTests(d, tRet).some((r) => r.agent === a && r.ok)), 40000, 'a self-test after return');
  const lat = Math.max(...realTests(d, tRet).map((r) => r.at)) - tRet;
  assert.ok(lat <= 36000, `return test latency ${lat} ms`);
  // ioreg yields nothing (null idle, like non-macOS): the next scheduled slot tests every agent as before.
  d.idle(null); const tNull = Date.now();
  await until(() => AGENTS.every((a) => realTests(d, tNull).some((r) => r.agent === a && r.ok)), 75000, 'null-idle slot to test every agent');
});

test('AIM_SELFTEST_WHILE_AWAY=1 restores self-tests while away', {timeout: 90000}, async (t) => {
  const d = await boot(t, {vars: {AIM_SELFTEST_WHILE_AWAY: '1'}});
  await until(() => AGENTS.every((a) => realTests(d, d.T0).some((r) => r.agent === a && r.ok)), 70000, 'opt-out slot to test every agent');
  assert.equal(stCalls(d, d.T0).length, AGENTS.length);
});
