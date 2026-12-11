import test from 'node:test';
import assert from 'node:assert/strict';
import { ChanHub } from '../relay/worker.js';
import { phoneChannel, seal, open } from '../home/phone.mjs';

test('ChanHub Durable Object: broadcasts down->phone and up->mac without leaking across roles', async () => {
  const sockets = [];
  const state = {
    acceptWebSocket(ws, tags = []) {
      ws._tags = tags;
      sockets.push(ws);
    },
    getWebSockets(tag) {
      return tag ? sockets.filter((s) => s._tags.includes(tag)) : sockets;
    },
    getTags(ws) {
      return ws._tags || [];
    },
  };

  // Mock Cloudflare WebSocketPair & 101 Response in Node test
  const origPair = globalThis.WebSocketPair;
  const origResponse = globalThis.Response;
  const sentMac = [];
  const sentPhone = [];
  let roleCounter = 0;
  globalThis.Response = class extends origResponse {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        this._wsStatus = 101;
        this.webSocket = init.webSocket;
      } else {
        super(body, init);
      }
    }
  };
  globalThis.WebSocketPair = class {
    constructor() {
      const idx = roleCounter++;
      const bucket = idx === 0 ? sentMac : sentPhone;
      const server = {
        send(m) {
          bucket.push(m);
        },
        close() {},
      };
      this[0] = server;
      this[1] = server;
    }
  };

  try {
    const hub = new ChanHub(state);
    await hub.fetch(new Request('https://do/ws?role=mac'));
    await hub.fetch(new Request('https://do/ws?role=phone'));

    await hub.fetch(
      new Request('https://do/broadcast', {
        method: 'POST',
        body: JSON.stringify({ dir: 'down', seq: 7, blob: 'ciphertext_down' }),
      })
    );
    await hub.fetch(
      new Request('https://do/broadcast', {
        method: 'POST',
        body: JSON.stringify({ dir: 'up', seq: 8, blob: 'ciphertext_up' }),
      })
    );

    assert.equal(sentPhone.length, 1);
    assert.deepEqual(JSON.parse(sentPhone[0]), { type: 'msg', seq: 7, blob: 'ciphertext_down' });
    assert.equal(sentMac.length, 1);
    assert.deepEqual(JSON.parse(sentMac[0]), { type: 'msg', seq: 8, blob: 'ciphertext_up' });
  } finally {
    globalThis.WebSocketPair = origPair;
    globalThis.Response = origResponse;
  }
});

test('phoneChannel: E2E AES-256-GCM WebSocket + replay catch-up dispatches cmd.* and pushes events', async () => {
  let savedCfg = null;
  const store = {
    get: () => savedCfg,
    set: (v) => {
      savedCfg = JSON.parse(JSON.stringify(v));
    },
    del: () => {
      savedCfg = null;
    },
  };

  const downQueue = [];
  const upQueue = [];
  let seq = 0;
  let fakeSock = null;

  const home = {
    async api(url, body) {
      if (url.startsWith('/v2/chan/create')) return { ok: true };
      if (url.startsWith('/v2/chan/delete')) return { ok: true };
      if (url.startsWith('/v2/chan/put')) {
        seq += 1;
        downQueue.push({ seq, blob: body.blob });
        return { ok: true, seq };
      }
      if (url.startsWith('/v2/chan/get')) {
        const after = Number(new URL('http://x' + url).searchParams.get('after') || 0);
        return { msgs: upQueue.filter((m) => m.seq > after) };
      }
      return { ok: true };
    },
  };

  const receivedCmds = [];
  const ch = phoneChannel({
    relay: 'https://relay.example.com',
    store,
    getHome: () => home,
    held: () => [],
    decide: async () => [200],
    onCommand: async (cmd) => {
      receivedCmds.push(cmd);
    },
    connectWs: () => {
      fakeSock = {
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send() {},
        close() {},
      };
      queueMicrotask(() => fakeSock.onopen?.());
      return fakeSock;
    },
    every: 60_000,
  });

  const pairingUrl = await ch.enroll();
  assert.ok(pairingUrl.includes('#c='));
  const frag = new URLSearchParams(pairingUrl.split('#')[1]);
  const k = frag.get('k');
  assert.ok(k);

  // 1. Push E2E Plan Card event Mac -> Phone and decrypt with shared key k
  const pushed = await ch.pushEvent({ type: 'run.plan_card', run: { id: 'run_1', goal: 'Test' } });
  assert.equal(pushed, true);
  assert.equal(downQueue.length, 1);
  const decryptedDown = await open(k, downQueue[0].blob);
  assert.equal(decryptedDown.type, 'run.plan_card');
  assert.equal(decryptedDown.run.id, 'run_1');

  // 2. Deliver live E2E command Phone -> Mac over WebSocket
  const wsBlob = await seal(k, { type: 'cmd.dispatch', req_id: 'r1', goal: 'Audit Arcana survey' });
  await fakeSock.onmessage({ data: JSON.stringify({ type: 'msg', seq: 11, blob: wsBlob }) });
  assert.equal(receivedCmds.length, 1);
  assert.equal(receivedCmds[0].type, 'cmd.dispatch');
  assert.equal(receivedCmds[0].goal, 'Audit Arcana survey');

  // 3. Deliver duplicate seq 11 + new seq 12 over replay poll -> dedupes 11, delivers 12!
  const pollBlob = await seal(k, { type: 'cmd.go', req_id: 'r2', run_id: 'run_1', review: 'auto' });
  upQueue.push({ seq: 11, blob: wsBlob }, { seq: 12, blob: pollBlob });
  await ch.tick();
  assert.equal(receivedCmds.length, 2);
  assert.equal(receivedCmds[1].type, 'cmd.go');
  assert.equal(receivedCmds[1].run_id, 'run_1');

  ch.stop();
});
