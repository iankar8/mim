// A dropped /v2/live socket must come back fast (first retry 250-750 ms instead of a flat 5 s), the drop itself must
// trigger one inbox read (so a message sent while we reconnect isn't stuck behind the 30 s poll), a relay that accepts
// and immediately drops must not make the daemon loop (backoff only resets after a socket stayed open >= 10 s, so
// steady failure settles at the old 5 s), and there is never more than one live socket.
// RECONNECT_DAEMON=<path> runs this against another daemon build (e.g. the base commit).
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

test('live socket reconnect backoff', async t => {
  await A.ready;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mim-reconnect-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const handle = 'owner', identity = A.newIdentity(), mac = A.newDevice();
  const account = JSON.stringify({handle, identity, account_token: 'acct', api_token: 'local', home: {handle, home_id: 'h_mac', home_token: 'home', agents: ['grok'], device: mac, pins: {}}});
  // Fake `security` on a PATH that holds nothing else (never the login Keychain).
  writeFileSync(path.join(dir, 'security'), '#!/bin/sh\n[ "$1" = find-generic-password ] || exit 0\n[ "$5" = fixture ] || exit 44\nprintf \'%s\\n\' \'' + account + '\'\n', {mode: 0o700});

  const live = new Set(), inbox = [], upgrades = [];
  let mode = 'ok', maxLive = 0; // ok | refuse (destroy before 101) | flap (send 101, then drop at once)
  const relay = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v2/inbox') { inbox.push(Date.now()); return res.end('{"messages":[]}'); }
    res.end('{}');
  });
  relay.on('upgrade', (req, sock) => {
    upgrades.push(Date.now()); sock.on('error', () => {});
    if (mode === 'refuse') return sock.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.on('data', () => {}); live.add(sock); maxLive = Math.max(maxLive, live.size); sock.on('close', () => live.delete(sock));
    if (mode === 'flap') setImmediate(() => sock.destroy());
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { for (const s of live) s.destroy(); relay.close(); relay.closeAllConnections(); });
  const portPicker = http.createServer();
  portPicker.listen(0, '127.0.0.1');
  await once(portPicker, 'listening');
  const port = portPicker.address().port;
  await new Promise(resolve => portPicker.close(resolve));

  const daemonPath = process.env.RECONNECT_DAEMON ? path.resolve(process.env.RECONNECT_DAEMON) : fileURLToPath(new URL('../home/daemon.mjs', import.meta.url));
  const daemon = spawn(process.execPath, [daemonPath], {
    env: {PATH: dir, HOME: dir, AIM_HOME_DIR: dir, AIM_KEY_NS: 'fixture', AIM_AGENTS: 'grok',
      AIM_PORT: String(port), AIM_RELAY: 'http://127.0.0.1:' + relay.address().port,
      AIM_NO_UPDATE: '1', AIM_NO_TRACK: '1', AIM_NO_MCP_AUTOCONFIG: '1', AIM_NO_RELAUNCH: '1', AIM_SELFTEST: '0', AIM_POLL_MS: '600000'},
    stdio: ['ignore', 'ignore', 'inherit']
  });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) { const exited = once(daemon, 'exit'); daemon.kill(); await exited; }
  });
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await delay(10); return fn(); };
  assert.ok(await waitFor(() => live.size > 0 && inbox.length > 0, 15000), 'daemon should open /v2/live and poll');
  const tLive = Date.now();
  const connected = async () => (await (await fetch(`http://127.0.0.1:${port}/api/status`, {headers: {'x-aim-token': 'local'}})).json()).connected;
  const drop = () => { for (const s of live) s.destroy(); };

  await t.test('after a long-lived socket drops: first retry within 750 ms and exactly one inbox read', async () => {
    await delay(Math.max(0, tLive + 10500 - Date.now())); // the socket has been up >= 10 s
    assert.equal(live.size, 1, 'one live socket to drop');
    mode = 'refuse'; // the first retry is refused, so only the drop itself can cause an inbox read
    const t0 = Date.now(), i0 = inbox.length, u0 = upgrades.length; drop();
    await delay(900);
    assert.ok(upgrades.length > u0, 'a reconnect was attempted within 900 ms of the drop (it used to wait a flat 5 s)');
    assert.ok(upgrades[u0] - t0 >= 200 && upgrades[u0] - t0 <= 850, `first retry ${upgrades[u0] - t0} ms after the drop (250-750 ms jittered)`);
    assert.equal(inbox.length - i0, 1, 'exactly one inbox read right after the drop (not stuck behind the 30 s poll, not a loop)');
    mode = 'ok';
    assert.ok(await waitFor(() => live.size === 1, 3000), 'reconnected on the next retry (500-1500 ms)');
  });

  await t.test('accept-then-drop flapping settles at the old 5 s retry instead of looping', async () => {
    mode = 'flap'; const u0 = upgrades.length; drop();
    await delay(14000);
    const mine = upgrades.slice(u0), gaps = mine.slice(1).map((x, i) => x - mine[i]);
    assert.ok(mine.length <= 7, `${mine.length} connect attempts in 14 s of flapping (gaps ${gaps.join(',')} ms)`);
    assert.ok(gaps.length && gaps.at(-1) >= 4500, `retry gap reached the 5 s cap (gaps ${gaps.join(',')} ms)`);
  });

  await t.test('after recovery there is exactly one live socket', async () => {
    mode = 'ok';
    assert.ok(await waitFor(() => live.size === 1, 7000), 'reconnected after the relay recovered');
    const u0 = upgrades.length; await delay(2500);
    assert.equal(live.size, 1, 'one live socket');
    assert.equal(upgrades.length, u0, 'no further connect attempts once the socket is up');
    assert.equal(await connected(), true, 'status.connected is true');
    assert.equal(maxLive, 1, 'never two live sockets at once');
  });
});
