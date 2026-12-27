// node --test test/phone-poll-ws.test.mjs
// While the Mac's owner-tagged channel socket is open, each live frame wakes its own ordered /v2/chan/get read,
// so the timer's network read only runs every safetyEvery. Held approvals keep the short cadence, and any socket
// that is closed, refused, tagged 'phone' or half-open still gets commands by poll.
// Local mock relay only; role and dir rules copied from relay/worker.js (ChanHub, /v2/chan/ws, /v2/chan/put|get).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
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

async function mockRelay() {
  const homes = new Map([['ht_owner', 'owner']]);
  const chans = new Map();
  const rows = [];
  const log = []; // { t, key, role }
  let seq = 0; // one counter across both directions, like chan_msgs.seq AUTOINCREMENT
  let wsMode = 'normal'; // 'normal' | 'reject' | 'legacyPhoneTag'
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
        for (const s of sockets) if (s.chan === chan && s.role === target) s.sock.write(frame(JSON.stringify({ type: 'msg', seq, blob: body.blob })));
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
    phonePut: (chan, token, blob) =>
      httpFetch(url + '/v2/chan/put?chan=' + chan, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ blob }) }).then((r) => r.json()),
    close: () => {
      for (const s of [...sockets, ...ghosts]) s.sock.destroy();
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}

async function setup(t, { wsMode = 'normal' } = {}) {
  const relay = await mockRelay();
  relay.setWsMode(wsMode);
  let saved = null;
  const got = [];
  const heldList = [];
  const home = new Home({ relay: relay.url, state: { home_token: 'ht_owner' }, fetchImpl: httpFetch });
  const ch = phoneChannel({
    relay: relay.url,
    store: { get: () => saved, set: (v) => (saved = JSON.parse(JSON.stringify(v))), del: () => (saved = null) },
    getHome: () => home,
    held: () => heldList,
    decide: async () => [200],
    onCommand: async (o) => got.push(o.req_id),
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
  return { relay, ch, got, heldList, put, send, until, macItems };
}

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

test('socket up: held approvals still go out on the short cadence with no extra reads', async (t) => {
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
  assert.ok(relay.gets(t0) <= 1, `GETs while pushing held items: ${relay.gets(t0)}`);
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
