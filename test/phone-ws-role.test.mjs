// node --test test/phone-ws-role.test.mjs
// The Mac's /v2/chan/ws socket must authenticate as the channel owner's home so the relay tags it 'mac' and pushes
// phone->Mac commands to it, and an echo of the Mac's own push must never move the replay cursor past an unread command.
// Local mock relay only; role and dir rules copied from relay/worker.js (ChanHub, /v2/chan/ws, /v2/chan/put|get).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { phoneChannel, seal } from '../home/phone.mjs';
import { httpFetch, connectWs } from '../home/net.mjs';
import { Home } from '../client/home.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = (t) => {
  const p = Buffer.from(t);
  return Buffer.concat([p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]), p]);
};

async function mockRelay({ wsMode = 'normal' } = {}) {
  const homes = new Map([['ht_owner', 'owner']]);
  const chans = new Map();
  const rows = [];
  let seq = 0; // one counter across both directions, like chan_msgs.seq AUTOINCREMENT
  const sockets = new Set();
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
      if (u.pathname === '/v2/chan/create') {
        chans.set(body.chan, { handle: homes.get(bearer(req)), token_hash: body.token_hash });
        return json(200, { ok: true });
      }
      const chan = u.searchParams.get('chan');
      const ch = chans.get(chan);
      if (!ch) return json(404, { error: 'No such channel' });
      const t = bearer(req);
      const role = owner(req, ch) ? 'mac' : t && sha(t) === ch.token_hash ? 'phone' : null;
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
    phonePut: (chan, token, blob) =>
      httpFetch(url + '/v2/chan/put?chan=' + chan, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ blob }) }).then((r) => r.json()),
    close: () => {
      for (const s of sockets) s.sock.destroy();
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}

async function setup(t, opts) {
  const relay = await mockRelay(opts);
  let saved = null;
  const got = [];
  const home = new Home({ relay: relay.url, state: { home_token: 'ht_owner' }, fetchImpl: httpFetch });
  const ch = phoneChannel({
    relay: relay.url,
    store: { get: () => saved, set: (v) => (saved = JSON.parse(JSON.stringify(v))), del: () => (saved = null) },
    getHome: () => home,
    held: () => [],
    decide: async () => [200],
    onCommand: async (o) => got.push(o.req_id),
    connectWs,
    every: 60_000, // the poll never fires during the test: only the socket or an explicit tick() can deliver
  });
  t.after(async () => {
    ch.stop();
    await relay.close();
  });
  const frag = new URLSearchParams((await ch.enroll()).split('#')[1]);
  const phone = { chan: frag.get('c'), token: frag.get('t'), k: frag.get('k') };
  const send = async (req_id) => relay.phonePut(phone.chan, phone.token, await seal(phone.k, { type: 'cmd.dispatch', req_id }));
  const until = async (fn, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (fn()) return true;
    return !!fn();
  };
  if (opts?.wsMode !== 'reject') assert.ok(await until(() => relay.sockets.size === 1, 3000), 'channel socket opened');
  await sleep(50); // let the onopen catch-up tick finish
  return { relay, ch, got, send, until };
}

test('Mac channel socket is tagged mac and gets phone commands live, not on the next poll', async (t) => {
  const { relay, got, send, until } = await setup(t);
  assert.deepEqual([...relay.sockets].map((s) => s.role), ['mac']);
  await send('live1');
  assert.ok(await until(() => got.includes('live1'), 1500), 'command arrived over the socket within 1.5 s (poll is 60 s)');
});

test('phone command followed by a Mac push in the same poll window is delivered exactly once', async (t) => {
  const { ch, got, send } = await setup(t);
  await send('race1');
  await sleep(100);
  assert.equal(await ch.pushEvent({ type: 'run.update', run: { id: 'r1' } }), true);
  await sleep(100);
  await ch.tick();
  assert.deepEqual(got, ['race1']);
});

test('an echo of the Mac push on a phone-tagged socket never skips an unread command', async (t) => {
  const { relay, ch, got, send } = await setup(t, { wsMode: 'legacyPhoneTag' });
  assert.deepEqual([...relay.sockets].map((s) => s.role), ['phone']);
  await send('echo1');
  await sleep(100);
  await ch.pushEvent({ type: 'run.update', run: { id: 'r1' } }); // echoed back to the phone-tagged socket with a higher seq
  await sleep(150);
  await ch.tick();
  assert.deepEqual(got, ['echo1']);
});

test('a rejected channel socket leaves the chan/get poll working', async (t) => {
  const { ch, got, send } = await setup(t, { wsMode: 'reject' });
  await send('poll1');
  await sleep(200);
  assert.equal(ch.wsState().ws_connected, false);
  await ch.tick();
  assert.deepEqual(got, ['poll1']);
});
