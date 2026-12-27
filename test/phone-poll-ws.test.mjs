// node --test test/phone-poll-ws.test.mjs
// While the Mac's owner-tagged channel socket is open, each live frame wakes its own ordered /v2/chan/get read,
// so the timer's network read only runs every safetyEvery when nothing is pending. Held approvals keep the short
// cadence, and any socket that is closed, refused, tagged 'phone' or half-open still gets commands by poll.
// An open socket can still miss a frame, so a held approval or any run that isn't DONE, FAILED or CANCELLED
// keeps the short read: a late Cancel, Apply, Go or decision must not let unwanted work start or continue.
// Local mock relay only; role and dir rules copied from relay/worker.js (ChanHub, /v2/chan/ws, /v2/chan/put|get).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { phoneChannel, seal, open } from '../home/phone.mjs';
import { httpFetch, connectWs } from '../home/net.mjs';
import { Home } from '../client/home.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = (t) => {
  const p = Buffer.from(t);
  return Buffer.concat([p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]), p]);
};
const EVERY = 100;
const SAFETY = 1000;
// Short-read bound: the next tick plus a read, with room for a busy machine. A safety read is ~SAFETY.
const SHORT = 2 * EVERY + 200;
const b64u = (b) => Buffer.from(b).toString('base64url');
const digest = (s) => createHash('sha256').update(s).digest();

// A phone passkey: signs approval decisions the way the approve page does.
function passkey(relayUrl) {
  const { origin, hostname } = new URL(relayUrl);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  let n = 0;
  return {
    pub: b64u(publicKey.export({ type: 'spki', format: 'der' })),
    decision(id, nonce, verdict) {
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin, challenge: b64u(digest(id + '|' + verdict + '|' + nonce)) }));
      const count = Buffer.alloc(4);
      count.writeUInt32BE(++n);
      const authData = Buffer.concat([digest(hostname), Buffer.from([5]), count]);
      const sig = sign('sha256', Buffer.concat([authData, digest(clientData)]), privateKey);
      return { type: 'decision', id, nonce, verdict, clientData: b64u(clientData), authData: b64u(authData), sig: b64u(sig) };
    },
  };
}

async function mockRelay() {
  const homes = new Map([['ht_owner', 'owner']]);
  const chans = new Map();
  const rows = [];
  const log = []; // { t, key, role }
  let seq = 0; // one counter across both directions, like chan_msgs.seq AUTOINCREMENT
  let wsMode = 'normal'; // 'normal' | 'reject' | 'legacyPhoneTag'
  let suppressUp = 0; // drop the next N phone->Mac notification frames; the rows are still stored
  const sockets = new Set();
  const ghosts = [];
  const bearer = (req) => String(req.headers.authorization || '').replace(/^Bearer /, '');
  const owner = (req, ch) => homes.get(bearer(req)) === ch.handle;
  const server = http.createServer((req, res) => {
    const c = [];
    req.on('data', (x) => c.push(x));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const body = c.length ? JSON.parse(Buffer.concat(c)) : {};
      const json = (code, o) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const entry = { t: Date.now(), key: req.method + ' ' + u.pathname, role: null };
      log.push(entry);
      if (u.pathname === '/v2/chan/create') {
        chans.set(body.chan, { handle: homes.get(bearer(req)), token_hash: body.token_hash });
        return json(200, { ok: true });
      }
      if (u.pathname === '/v2/chan/delete') return json(200, { ok: true });
      const chan = u.searchParams.get('chan');
      const ch = chans.get(chan);
      if (!ch) return json(404, { error: 'No such channel' });
      const t = bearer(req);
      const role = owner(req, ch) ? 'mac' : t && sha(t) === ch.token_hash ? 'phone' : null;
      entry.role = role;
      if (!role) return json(401, { error: 'Not allowed' });
      if (u.pathname === '/v2/chan/put') {
        const dir = role === 'mac' ? 'down' : 'up';
        rows.push({ seq: ++seq, chan, dir, blob: body.blob });
        const target = dir === 'down' ? 'phone' : 'mac';
        if (dir === 'up' && suppressUp > 0) suppressUp--;
        else for (const s of sockets) if (s.chan === chan && s.role === target) s.sock.write(frame(JSON.stringify({ type: 'msg', seq, blob: body.blob })));
        return json(200, { ok: true, seq });
      }
      const after = +u.searchParams.get('after') || 0;
      json(200, { msgs: rows.filter((r) => r.chan === chan && r.dir === (role === 'mac' ? 'up' : 'down') && r.seq > after).slice(0, 50).map(({ seq, blob }) => ({ seq, blob })) });
    });
  });
  server.on('upgrade', (req, sock) => {
    sock.on('error', () => {});
    log.push({ t: Date.now(), key: 'WS', role: null });
    const u = new URL(req.url, 'http://x');
    const ch = chans.get(u.searchParams.get('chan'));
    const t = bearer(req) || u.searchParams.get('token') || '';
    let role = ch && (owner(req, ch) ? 'mac' : t && sha(t) === ch.token_hash ? 'phone' : null);
    if (wsMode === 'reject') role = null;
    if (wsMode === 'legacyPhoneTag' && role) role = 'phone';
    if (!role) {
      sock.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const s = { sock, role, chan: u.searchParams.get('chan') };
    sockets.add(s);
    sock.on('data', () => {});
    sock.on('close', () => sockets.delete(s));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    url,
    sockets,
    rows,
    gets: (since = 0) => log.filter((e) => e.key === 'GET /v2/chan/get' && e.t >= since).length,
    setWsMode: (m) => { wsMode = m; },
    // Server-side close, then refuse reconnects.
    dropWs: () => { wsMode = 'reject'; for (const s of sockets) s.sock.destroy(); },
    // The relay stops delivering frames but the TCP connection stays up: the client never sees a close.
    halfOpen: () => { ghosts.push(...sockets); sockets.clear(); },
    // The broadcast is best-effort (ctx.waitUntil(...).catch()): one frame can be lost on a working socket.
    suppress: (n = 1) => { suppressUp += n; },
    phonePut: (chan, token, blob) =>
      httpFetch(url + '/v2/chan/put?chan=' + chan, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ blob }) }).then((r) => r.json()),
    close: () => {
      for (const s of [...sockets, ...ghosts]) s.sock.destroy();
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}

// runs: what the harness reports to listRuns(). onRunCommand: a stand-in for the harness acting on a command.
async function setup(t, { wsMode = 'normal', runs = [], listRuns, onRunCommand = null } = {}) {
  const relay = await mockRelay();
  relay.setWsMode(wsMode);
  let saved = null;
  const got = [];
  const decided = [];
  const heldList = [];
  const home = new Home({ relay: relay.url, state: { home_token: 'ht_owner' }, fetchImpl: httpFetch });
  const ch = phoneChannel({
    relay: relay.url,
    store: { get: () => saved, set: (v) => (saved = JSON.parse(JSON.stringify(v))), del: () => (saved = null) },
    getHome: () => home,
    held: () => heldList,
    decide: async (id, verdict) => { decided.push({ id, verdict }); return [200]; },
    onCommand: async (o) => { got.push(o.req_id); onRunCommand?.(o, runs); },
    listRuns: listRuns === undefined ? () => runs.map((r) => ({ ...r })) : listRuns,
    connectWs,
    every: EVERY,
    safetyEvery: SAFETY,
  });
  t.after(async () => {
    ch.stop();
    await relay.close();
  });
  const frag = new URLSearchParams((await ch.enroll()).split('#')[1]);
  const phone = { chan: frag.get('c'), token: frag.get('t'), k: frag.get('k') };
  const put = async (o) => relay.phonePut(phone.chan, phone.token, await seal(phone.k, o));
  const send = (req_id) => put({ type: 'cmd.dispatch', req_id });
  const until = async (fn, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (await fn()) return true;
    return !!(await fn());
  };
  const macItems = async () => {
    const out = [];
    for (const r of relay.rows) if (r.dir === 'down') out.push(await open(phone.k, r.blob));
    return out;
  };
  if (wsMode !== 'reject') assert.ok(await until(() => relay.sockets.size === 1 && ch.wsState().ws_connected, 3000), 'channel socket opened');
  await sleep(50); // let the onopen catch-up read finish
  return { relay, ch, got, decided, heldList, runs, phone, put, send, until, macItems };
}

// How a phone command can miss its live wake-up while the client still sees an open socket.
const cut = (relay, mode) => (mode === 'suppressed' ? relay.suppress(1) : relay.halfOpen());

test('socket up: the timer reads the relay only every safetyEvery, commands stay live', async (t) => {
  const { relay, got, send, until } = await setup(t);
  const t0 = Date.now();
  await sleep(1200); // 12 timer ticks
  const idle = relay.gets(t0);
  assert.ok(idle <= 3, `idle socket-up GETs in 1.2 s at every=${EVERY}: ${idle} (expected <= 3, a 4 s-style poll does ~12)`);
  const s = Date.now();
  await send('live1');
  assert.ok(await until(() => got.includes('live1'), 500), 'live command arrived over the socket');
  assert.ok(Date.now() - s < 500);
});

test('socket up: held approvals go out on the short cadence, reads relax once they clear', async (t) => {
  const { relay, heldList, put, until, macItems } = await setup(t);
  await put({ type: 'enroll', cred_id: 'cred1', pub: 'pub1' });
  assert.ok(await until(() => relay.rows.some((r) => r.dir === 'down'), 1000), 'enrolled reply');
  await sleep(SAFETY + 2 * EVERY); // past one safety read, so the next one is a full safetyEvery away
  const t0 = Date.now();
  heldList.push({ id: 'h1', kind: 'outgoing', to: 'bob' });
  const pushed = (type) => async () => (await macItems()).some((o) => o.type === type && o.id === 'h1');
  assert.ok(await until(pushed('item'), 4 * EVERY), 'held item pushed within a few ticks');
  const t1 = Date.now();
  heldList.length = 0;
  assert.ok(await until(pushed('cleared'), 4 * EVERY), 'cleared within a few ticks');
  assert.ok(Date.now() - t0 < SAFETY && Date.now() - t1 < 4 * EVERY, 'held work did not wait for the safety read');
  await sleep(2 * EVERY);
  const t2 = Date.now();
  await sleep(1200);
  assert.ok(relay.gets(t2) <= 3, `GETs in 1.2 s after the held item cleared: ${relay.gets(t2)} (expected <= 3)`);
});

test('socket dropped and refused: the short network poll resumes and delivers', async (t) => {
  const { relay, ch, got, send, until } = await setup(t);
  relay.dropWs();
  assert.ok(await until(() => !ch.wsState().ws_connected, 1000), 'client saw the close');
  const t0 = Date.now();
  await sleep(1000);
  const n = relay.gets(t0);
  assert.ok(n >= 6, `GETs in 1 s with the socket down: ${n} (expected ~10)`);
  const s = Date.now();
  await send('down1');
  assert.ok(await until(() => got.includes('down1'), 2 * EVERY + 300), 'delivered by poll');
  assert.ok(Date.now() - s < 2 * EVERY + 300);
});

test('upgrade refused: the short network poll keeps working', async (t) => {
  const { relay, ch, got, send, until } = await setup(t, { wsMode: 'reject' });
  const t0 = Date.now();
  await sleep(1000);
  assert.equal(ch.wsState().ws_connected, false);
  const n = relay.gets(t0);
  assert.ok(n >= 6, `GETs in 1 s with the upgrade refused: ${n} (expected ~10)`);
  await send('refused1');
  assert.ok(await until(() => got.includes('refused1'), 2 * EVERY + 300), 'delivered by poll');
});

test('socket tagged phone (echoes our own push): the short network poll resumes', async (t) => {
  const { relay, ch, got, send, until } = await setup(t, { wsMode: 'legacyPhoneTag' });
  await ch.pushEvent({ type: 'run.update', run: { id: 'r1' } }); // echoed back to the phone-tagged socket
  await sleep(100);
  const t0 = Date.now();
  await sleep(1000);
  const n = relay.gets(t0);
  assert.ok(n >= 6, `GETs in 1 s on a phone-tagged socket: ${n} (expected ~10)`);
  await send('legacy1');
  assert.ok(await until(() => got.includes('legacy1'), 2 * EVERY + 300), 'delivered by poll');
});

test('half-open socket: worst-case delivery is the safety interval, no loss', async (t) => {
  const { relay, ch, got, send, until } = await setup(t);
  relay.halfOpen();
  await sleep(50);
  const n0 = relay.gets();
  assert.ok(await until(() => relay.gets() > n0, SAFETY + 3 * EVERY), 'a safety read happened');
  const s = Date.now();
  await send('half1'); // just after a read: the worst case
  assert.ok(await until(() => got.includes('half1'), SAFETY + 3 * EVERY + 300), 'delivered by the safety read');
  const ms = Date.now() - s;
  assert.ok(ms <= SAFETY + 2 * EVERY + 200, `half-open worst case ${ms} ms (safetyEvery ${SAFETY})`);
  assert.equal(ch.wsState().ws_connected, true, 'the client never saw a close');
});

for (const mode of ['live', 'half-open']) {
  test(`a burst of 120 commands (${mode}) arrives once each, in order`, async (t) => {
    const { relay, got, send, until } = await setup(t);
    if (mode === 'half-open') relay.halfOpen();
    const want = [];
    for (let i = 0; i < 120; i++) {
      want.push('b' + i);
      await send('b' + i);
    }
    assert.ok(await until(() => got.length >= 120, SAFETY + 2000), `delivered ${got.length}/120`);
    await sleep(3 * EVERY);
    assert.deepEqual(got, want);
  });
}

test('socket up, only DONE, CANCELLED and FAILED runs, nothing held: still the safety cadence', async (t) => {
  const runs = [{ id: 'a', status: 'DONE' }, { id: 'b', status: 'CANCELLED' }, { id: 'c', status: 'FAILED' }];
  const { relay } = await setup(t, { runs });
  const t0 = Date.now();
  await sleep(1200);
  assert.ok(relay.gets(t0) <= 3, `idle GETs in 1.2 s with only finished runs: ${relay.gets(t0)} (expected <= 3)`);
});

test('socket up: any unfinished run or a held approval keeps the short read, finished state relaxes it', async (t) => {
  const { relay, heldList, runs } = await setup(t);
  const states = ['PLANNING', 'AWAITING_GO', 'RUNNING', 'REVIEWING', 'NEEDS_ME', 'PAUSED', 'WAITING_FOR_MAC', undefined, 'SOME_NEW_STATE'];
  for (const status of states) {
    runs.splice(0, runs.length, { id: 'done', status: 'DONE' }, { id: 'r1', status });
    const t0 = Date.now();
    await sleep(6 * EVERY);
    assert.ok(relay.gets(t0) >= 4, `GETs in ${6 * EVERY} ms with a ${status} run: ${relay.gets(t0)} (expected ~6)`);
  }
  runs.length = 0;
  heldList.push({ id: 'h1', kind: 'outgoing', to: 'bob' });
  let t0 = Date.now();
  await sleep(6 * EVERY);
  assert.ok(relay.gets(t0) >= 4, `GETs in ${6 * EVERY} ms with a held approval: ${relay.gets(t0)} (expected ~6)`);
  heldList.length = 0;
  runs.push({ id: 'r1', status: 'CANCELLED' });
  await sleep(2 * EVERY);
  t0 = Date.now();
  await sleep(1200);
  assert.ok(relay.gets(t0) <= 3, `GETs in 1.2 s once everything finished: ${relay.gets(t0)} (expected <= 3)`);
});

for (const [name, listRuns] of [['missing', null], ['throwing', () => { throw new Error('harness not ready'); }], ['not a list', () => ({})]]) {
  test(`socket up: run state ${name} counts as pending and keeps the short read`, async (t) => {
    const { relay } = await setup(t, { listRuns });
    const t0 = Date.now();
    await sleep(6 * EVERY);
    assert.ok(relay.gets(t0) >= 4, `GETs in ${6 * EVERY} ms: ${relay.gets(t0)} (expected ~6)`);
  });
}

for (const mode of ['suppressed', 'half-open']) {
  for (const [status, type] of [['RUNNING', 'cmd.cancel'], ['NEEDS_ME', 'cmd.apply'], ['NEEDS_ME', 'cmd.cancel'], ['AWAITING_GO', 'cmd.go'],
    ['AWAITING_GO', 'cmd.cancel'], ['WAITING_FOR_MAC', 'cmd.cancel'], ['PAUSED', 'cmd.cancel']]) {
    test(`${status} run, ${type} with its frame ${mode}: delivered by the next short read`, async (t) => {
      const { relay, got, put, until } = await setup(t, { runs: [{ id: 'r1', status }] });
      cut(relay, mode);
      const s = Date.now();
      await put({ type, req_id: 'x1', run_id: 'r1' });
      assert.ok(await until(() => got.includes('x1'), SAFETY + 3 * EVERY), 'delivered');
      const ms = Date.now() - s;
      assert.ok(ms <= SHORT, `${type} took ${ms} ms (expected <= ${SHORT}; the safety read is ~${SAFETY})`);
    });
  }

  // Direct mode: job one holds the folder and job two is PAUSED behind it. The phone cancels job two, that frame is
  // lost, and job one releases the folder a few ticks later. Job two must never start.
  test(`queued job cancelled with its frame ${mode}: job two never starts`, async (t) => {
    const onRunCommand = (o, runs) => {
      if (o.type === 'cmd.dispatch') runs.push({ id: 'job2', status: 'PAUSED' });
      const r = runs.find((x) => x.id === o.run_id);
      if (o.type === 'cmd.cancel' && r && r.status !== 'DONE') r.status = 'CANCELLED';
    };
    const { relay, ch, got, runs, put, until, macItems } = await setup(t, { runs: [{ id: 'job1', status: 'RUNNING' }], onRunCommand });
    await put({ type: 'cmd.dispatch', req_id: 'd2' });
    assert.ok(await until(() => runs.some((r) => r.id === 'job2'), 500), 'job two queued over the live socket');
    await sleep(20);
    cut(relay, mode);
    await put({ type: 'cmd.cancel', req_id: 'c2', run_id: 'job2' });
    let started = false;
    const release = setTimeout(() => {
      runs[0].status = 'DONE';
      const j2 = runs.find((r) => r.id === 'job2');
      if (j2.status !== 'PAUSED') return;
      j2.status = 'RUNNING';
      started = true;
      setTimeout(() => {
        j2.status = 'DONE';
        ch.pushEvent({ type: 'run.deliverable', run_id: 'job2' });
      }, EVERY).unref();
    }, 3 * EVERY);
    t.after(() => clearTimeout(release));
    assert.ok(await until(() => got.includes('c2'), SAFETY + 3 * EVERY), 'cancel delivered');
    await sleep(5 * EVERY);
    assert.equal(started, false, 'job two started before the cancel was read');
    assert.equal(runs.find((r) => r.id === 'job2').status, 'CANCELLED');
    assert.ok(!(await macItems()).some((o) => o.type === 'run.deliverable'), 'no deliverable for the cancelled job');
  });

  test(`held approval decision with its frame ${mode}: applied by the next short read`, async (t) => {
    const { relay, decided, heldList, put, until, macItems } = await setup(t);
    const key = passkey(relay.url);
    await put({ type: 'enroll', cred_id: 'cred1', pub: key.pub });
    assert.ok(await until(async () => (await macItems()).some((o) => o.type === 'enrolled'), 1000), 'enrolled');
    heldList.push({ id: 'h1', kind: 'outgoing', to: 'bob' });
    let item;
    assert.ok(await until(async () => (item = (await macItems()).find((o) => o.type === 'item' && o.id === 'h1')), 4 * EVERY), 'held item pushed');
    cut(relay, mode);
    const s = Date.now();
    await put(key.decision('h1', item.nonce, 'decline'));
    assert.ok(await until(() => decided.some((d) => d.id === 'h1'), SAFETY + 3 * EVERY), 'decision applied');
    const ms = Date.now() - s;
    assert.ok(ms <= SHORT, `decision took ${ms} ms (expected <= ${SHORT}; the safety read is ~${SAFETY})`);
  });
}

test('socket up: a live Cancel for a running job still arrives over the socket at once', async (t) => {
  const { got, put, until } = await setup(t, { runs: [{ id: 'r1', status: 'RUNNING' }] });
  await sleep(EVERY / 2);
  const s = Date.now();
  await put({ type: 'cmd.cancel', req_id: 'live-c', run_id: 'r1' });
  assert.ok(await until(() => got.includes('live-c'), 500), 'delivered');
  assert.ok(Date.now() - s < EVERY / 2, `live cancel took ${Date.now() - s} ms`);
});
