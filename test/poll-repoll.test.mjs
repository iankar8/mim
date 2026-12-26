// A WebSocket wake that lands while an inbox poll is in flight must not be dropped: the daemon owes exactly one
// follow-up poll after a clean poll (many wakes coalesce into one), none after a failed poll or one that ends with
// status.last_error set (backoff stays intact), and the follow-up waits (bounded) for acks already in flight so the
// relay page can advance. REPOLL_DAEMON=<path> runs this against another daemon build (e.g. the base commit).
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import * as A from '../client/aim.mjs';

test('live wakes during an in-flight poll', async t => {
  await A.ready;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mim-repoll-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  // Synthetic owner account: this Mac plus a second home on the same account that sends sealed delivery receipts.
  const handle = 'owner', identity = A.newIdentity(), mac = A.newDevice(), vm = A.newDevice(), nowS = Math.floor(Date.now() / 1000);
  const certs = [['h_mac', mac, ['grok']], ['h_vm', vm, ['grok']]].map(([home_id, d, agents]) => ({home_id, cert: A.certify(identity, {handle, home_id, sign_key: d.sign_pub, box_key: d.box_pub, agents}, 86400, nowS)}));
  const account = JSON.stringify({handle, identity, account_token: 'acct', api_token: 'local', home: {handle, home_id: 'h_mac', home_token: 'home', agents: ['grok'], device: mac, pins: {}}});
  // Fake `security` on a PATH that holds nothing else (never the login Keychain).
  writeFileSync(path.join(dir, 'security'), '#!/bin/sh\n[ "$1" = find-generic-password ] || exit 0\n[ "$5" = fixture ] || exit 44\nprintf \'%s\\n\' \'' + account + '\'\n', {mode: 0o700});
  const receipt = n => ({id: 'r_' + n + '_' + Date.now(), from_handle: handle, from_home: 'h_vm', to_agent: 'me',
    envelope: A.seal(vm, {handle, agent: 'grok', home: 'h_vm'}, {handle, agent: 'me'}, mac.box_pub, {receipt: 'delivered', for: 'o_missing_' + n})});

  const live = new Set(), inbox = [], acks = [];
  let hold = null, ackDelay = 0, certPosts = 0; // hold: the next inbox GET gets `wakes` wake frames while in flight, then `status`/`body`
  const wake = n => { const f = Buffer.from([0x81, 4, ...Buffer.from('wake')]); for (let i = 0; i < n; i++) for (const s of live) s.write(f); };
  const relay = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v2/inbox') {
      inbox.push(Date.now());
      const h = hold; hold = null;
      if (!h) return res.end('{"messages":[]}');
      await delay(100); wake(h.wakes); await delay(300);
      res.statusCode = h.status || 200; return res.end(JSON.stringify(h.body || (res.statusCode === 200 ? {messages: []} : {error: 'relay busy'})));
    }
    if (req.url === '/v2/ack') { const t0 = Date.now(); for await (const _ of req); await delay(ackDelay); acks.push({t0, end: Date.now()}); return res.end('{"ok":true}'); }
    if (req.url === '/v2/identity/' + handle) return res.end(JSON.stringify({handle, identity_key: identity.pub, homes: certs}));
    if (req.url === '/v2/identity/stranger') return res.end(JSON.stringify({handle: 'stranger', identity_key: 'k_stranger', homes: []}));
    if (req.url === '/v2/home/cert') { certPosts++; res.statusCode = 503; return res.end('{"error":"cert store down"}'); } // renew() fails, setting status.last_error
    res.end('{}');
  });
  relay.on('upgrade', (req, sock) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.on('data', () => {}); sock.on('error', () => {}); live.add(sock); sock.on('close', () => live.delete(sock));
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { for (const s of live) s.destroy(); relay.close(); relay.closeAllConnections(); });
  const portPicker = http.createServer();
  portPicker.listen(0, '127.0.0.1');
  await once(portPicker, 'listening');
  const port = portPicker.address().port;
  await new Promise(resolve => portPicker.close(resolve));

  const daemonPath = process.env.REPOLL_DAEMON ? path.resolve(process.env.REPOLL_DAEMON) : fileURLToPath(new URL('../home/daemon.mjs', import.meta.url));
  const daemon = spawn(process.execPath, [daemonPath], {
    env: {PATH: dir, HOME: dir, AIM_HOME_DIR: dir, AIM_KEY_NS: 'fixture', AIM_AGENTS: 'grok',
      AIM_PORT: String(port), AIM_RELAY: 'http://127.0.0.1:' + relay.address().port,
      AIM_NO_UPDATE: '1', AIM_NO_TRACK: '1', AIM_NO_MCP_AUTOCONFIG: '1', AIM_NO_RELAUNCH: '1', AIM_SELFTEST: '0', AIM_POLL_MS: '600000'},
    stdio: ['ignore', 'ignore', 'inherit']
  });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) { const exited = once(daemon, 'exit'); daemon.kill(); await exited; }
  });
  const end = Date.now() + 15000;
  while ((live.size === 0 || inbox.length === 0) && Date.now() < end && daemon.exitCode === null) await delay(20);
  assert.ok(live.size > 0 && inbox.length > 0, 'daemon should open /v2/live and poll');
  await delay(1000); // let startup polls and the startup renew settle
  const lastError = async () => (await (await fetch(`http://127.0.0.1:${port}/api/status`, {headers: {'x-aim-token': 'local'}})).json()).last_error;
  // Run one scenario; return the inbox GET arrival times (relative to the first one) seen within `ms`.
  const step = async (setup, ms = 1500) => { const n = inbox.length; setup(); await delay(ms); const got = inbox.slice(n); return got.map(x => x - got[0]); };

  await t.test('(b) a failed poll gives no follow-up', async () => {
    assert.equal((await step(() => { hold = {wakes: 5, status: 500}; wake(1); })).length, 1, 'no follow-up poll after a failed poll');
    // ...and leaves no stale flag that fires an extra poll later.
    assert.equal((await step(() => wake(1))).length, 1, 'a single idle wake gives exactly one poll');
  });

  await t.test('(a) wakes during a successful poll give exactly one follow-up', async () => {
    assert.equal((await step(() => { hold = {wakes: 5}; wake(1); })).length, 2, 'exactly one follow-up poll for five wakes during a successful poll');
  });

  await t.test('(c) a poll that ends with status.last_error set gives no follow-up', async () => {
    // A row from an unverifiable sender makes poll() start renew() (which fails fast) and then await the slow
    // rejected-row ack, so the poll succeeds but ends with last_error = "renew: ...". This stands in for any
    // poll that "succeeds" with an error recorded, e.g. deferred sender lookups.
    ackDelay = 400; const posts = certPosts;
    const row = {id: 'x_' + Date.now(), from_handle: 'stranger', from_home: 'h_x', to_agent: 'grok', envelope: {}};
    assert.equal((await step(() => { hold = {wakes: 5, body: {messages: [row]}}; wake(1); })).length, 1, 'no follow-up poll when the poll ended with last_error set');
    assert.ok(certPosts > posts, 'the auto-renew ran during the poll');
    assert.match(String(await lastError()), /^renew: /, 'the poll ended with last_error set');
    ackDelay = 0;
    assert.equal((await step(() => wake(1))).length, 1, 'an idle wake still polls (and clears last_error)');
    assert.equal(await lastError(), null);
  });

  await t.test('(d) the follow-up waits for acks already in flight', async () => {
    ackDelay = 700; const a0 = acks.length;
    const got = await step(() => { hold = {wakes: 5, body: {messages: [receipt(1), receipt(2), receipt(3)]}}; wake(1); }, 2500);
    assert.equal(got.length, 2, 'exactly one follow-up poll');
    const mine = acks.slice(a0);
    assert.ok(mine.length > 0, 'the receipts were acked');
    const t0 = Math.min(...mine.map(a => a.t0)), ackEnd = Math.max(...mine.map(a => a.end));
    assert.ok(inbox.at(-1) >= ackEnd, `follow-up inbox GET (${inbox.at(-1) - t0} ms after the first ack request) must come after the last ack response (${ackEnd - t0} ms)`);
    ackDelay = 0;
  });

  await t.test('(e) a stuck ack delays the follow-up by at most about 3 s', async () => {
    ackDelay = 4500; const a0 = acks.length;
    const got = await step(() => { hold = {wakes: 2, body: {messages: [receipt(4)]}}; wake(1); }, 6000);
    assert.equal(got.length, 2, 'exactly one follow-up poll even when the ack is stuck');
    assert.ok(got[1] >= 3000 && got[1] < 4500, `follow-up ran when the 3 s bound expired (${got[1]} ms after the first GET started)`);
    assert.ok(acks.slice(a0)[0]?.end >= inbox.at(-1), 'the ack was still in flight when the follow-up ran');
    ackDelay = 0;
  });
});
