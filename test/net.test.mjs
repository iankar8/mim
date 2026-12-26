// Unit tests for lightweight node:http/https/tls transport (home/net.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { httpFetch, connectWs } from '../home/net.mjs';

test('httpFetch handles GET/POST, redirects (stripping cross-origin auth), and AbortSignal', async () => {
  const seenAuth = [];
  const target = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization || null);
    if (req.url === '/echo' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json', 'x-custom': 'yes' });
        res.end(JSON.stringify({ body: Buffer.concat(chunks).toString('utf8'), hdr: req.headers['x-test'] }));
      });
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => { if (!res.writableEnded) { res.writeHead(200); res.end('late'); } }, 400);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const tPort = target.address().port;

  const redir = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${tPort}/ok` });
    res.end();
  });
  await new Promise((r) => redir.listen(0, '127.0.0.1', r));
  const rPort = redir.address().port;

  try {
    const postRes = await httpFetch(`http://127.0.0.1:${tPort}/echo`, {
      method: 'POST',
      headers: { 'x-test': 'abc', 'content-type': 'application/json' },
      body: '{"hi":1}',
    });
    assert.equal(postRes.status, 201);
    assert.equal(postRes.ok, true);
    assert.equal(postRes.headers.get('x-custom'), 'yes');
    assert.deepEqual(await postRes.json(), { body: '{"hi":1}', hdr: 'abc' });

    // Cross-origin (different port) redirect must strip authorization header
    const headerEvents = [];
    const rRes = await httpFetch(`http://127.0.0.1:${rPort}/start`, {
      headers: { authorization: 'Bearer secret123' },
      onHeaders: (status, headers) => headerEvents.push([status, headers['content-type']]),
    });
    assert.equal(rRes.status, 200);
    assert.deepEqual(headerEvents, [[200, 'application/json']], 'only the final response is observed');
    assert.deepEqual(await rRes.json(), { ok: true });
    assert.equal(seenAuth[seenAuth.length - 1], null);

    await assert.rejects(
      () => httpFetch(`http://127.0.0.1:${tPort}/ok`, { onHeaders() { throw new Error('observer failed'); } }),
      /observer failed/
    );
    await assert.rejects(
      () => httpFetch(`http://127.0.0.1:${tPort}/slow`, { signal: AbortSignal.timeout(40) }),
      (e) => e.name === 'AbortError'
    );
  } finally {
    target.close();
    redir.close();
  }
});

test('httpFetch can cancel before dispatch when a queued request gets a socket', {timeout:15000}, async () => {
  const held = [], served = [];
  let full;
  const occupied = new Promise(resolve => { full = resolve; });
  const server = http.createServer((req, res) => {
    served.push(req.url);
    if (req.url !== '/hold') return res.end('ok');
    held.push(res);
    if (held.length === 4) full();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  // The loopback HTTP agent has four sockets. Hold all of them.
  const demand = [];
  const requests = Array.from({length:4}, () => httpFetch(url+'/hold', {
    onSocket: waiting => demand.push(waiting),
  }));
  try {
    await occupied;
    assert.equal(demand.length, 4);
    assert.ok(demand.every(waiting => !waiting()));
    let assigned = 0;
    const backoff = new AbortController();
    const waiting = httpFetch(url+'/backoff', {
      signal: backoff.signal,
      onSocket() { assigned++; },
    });
    assert.ok(demand.every(check => check()), 'all four sockets can serve queued demand');
    backoff.abort();
    await assert.rejects(waiting, {name:'AbortError'});
    assert.ok(demand.every(check => !check()), 'abandoned requests do not count as demand');
    const cancel = new AbortController();
    const queued = httpFetch(url+'/cancel', {
      signal: cancel.signal,
      onSocket() { assigned++; cancel.abort(); },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(assigned, 0);
    held[0].end('ok');
    await assert.rejects(queued, {name:'AbortError'});
    assert.equal(assigned, 1);
    await assert.rejects(
      () => httpFetch(url+'/error', { onSocket() { throw new Error('assignment failed'); } }),
      /assignment failed/
    );
    await httpFetch(url+'/probe');
    assert.deepEqual(served, ['/hold', '/hold', '/hold', '/hold', '/probe']);
  } finally {
    for (const res of held) if (!res.writableEnded) res.end('ok');
    await Promise.allSettled(requests);
    server.closeAllConnections();
    server.close();
  }
});

test('connectWs completes RFC6455 handshake, reads text + fragmented frames, and answers Ping with masked Pong', async () => {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  let gotPong = false;
  let serverClosed = false;

  const srv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  srv.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    sock.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    // 1. Send unfragmented text frame "wake"
    const p1 = Buffer.from('wake');
    sock.write(Buffer.concat([Buffer.from([0x81, p1.length]), p1]));
    // 2. Send fragmented text frame "hello " + "world"
    const f1 = Buffer.from('hello '), f2 = Buffer.from('world');
    sock.write(Buffer.concat([Buffer.from([0x01, f1.length]), f1]));
    sock.write(Buffer.concat([Buffer.from([0x80, f2.length]), f2]));
    // 3. Send Ping "ping" and verify client sends masked Pong
    const ping = Buffer.from('ping');
    sock.write(Buffer.concat([Buffer.from([0x89, ping.length]), ping]));

    sock.on('data', (d) => {
      if ((d[0] & 0x0f) === 0xA && (d[1] & 0x80) !== 0) {
        const len = d[1] & 0x7f;
        const mask = d.subarray(2, 6);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = d[6 + i] ^ mask[i & 3];
        if (out.toString('utf8') === 'ping') gotPong = true;
      }
      if ((d[0] & 0x0f) === 0x8) serverClosed = true;
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const msgs = [];
    let opened = false;
    let closed = false;
    const ws = connectWs(`ws://127.0.0.1:${port}/v2/live`, { headers: { authorization: 'Bearer tok' } });
    ws.onopen = () => { opened = true; };
    ws.onmessage = (ev) => msgs.push(ev.data);
    ws.onclose = () => { closed = true; };

    for (let i = 0; i < 40 && (!gotPong || msgs.length < 2); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(opened, true);
    assert.deepEqual(msgs, ['wake', 'hello world']);
    assert.equal(gotPong, true);
    ws.close();
    for (let i = 0; i < 20 && !serverClosed; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(closed, true);
    assert.equal(serverClosed, true);
  } finally {
    srv.close();
  }
});
