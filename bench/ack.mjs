// From either checkout: node /path/to/bench/ack.mjs [receipts] [ACK delay ms] [other delay ms] [runs] [history rows]
// ACK_CONSTRAINED=1 runs the child with JS optimizing compilers and Sparkplug disabled and a 48 MiB old-space cap.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function withHome(run, { ackDelay = 0, delay = 0, rows = 100, agent = false, inspect = true, tls = false, root = resolve(import.meta.dirname, '..') } = {}) {
  const A = await import(pathToFileURL(join(root, 'client/aim.mjs')));
  await A.ready;
  const dir = mkdtempSync(join(tmpdir(), 'mim-ack-'));
  const write = (name, data, opts) => writeFileSync(join(dir, name), data, opts);
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '';
  const identity = A.newIdentity(), sender = A.newDevice(), device = A.newDevice();
  const cert = A.certify(identity, { handle: 'test', home_id: 'other', sign_key: sender.sign_pub,
    box_key: sender.box_pub, agents: ['remote'] });
  const messages = [], calls = [], acked = new Set(), sends = [];
  let child, ws, stderr = '';
  const state = { dir, write, read, calls, acked, sends, drop: false, polls: 0, identities: 0,
    inviteRequests:0,
    disconnect() { ws.destroy(); },
    replyBody(send) { return A.open(sender, send.copies[0].envelope, device.sign_pub).body; },
    enqueue(id, body, agent = 'me') {
      const envelope = A.seal(sender, {handle:'test', agent:'remote', home:'other'},
        {handle:'test', agent}, device.box_pub, body);
      const message = { id, from_handle:'test', from_home:'other', to_agent:agent, envelope };
      messages.push(message);
      return message;
    },
    receipts(n) {
      for (let i = 0; i < n; i++) state.enqueue('r' + i, { receipt:'delivered', for:'m' + i });
    },
    poll() { ws.write(Buffer.from([0x81, 2, 123, 125])); }, // text frame "{}"
    async until(predicate, timeout = 8000) {
      const end = performance.now() + timeout;
      while (!predicate()) {
        if (child.exitCode !== null || child.signalCode || performance.now() > end)
          throw new Error(`polls=${state.polls}, ACKs=${calls.length}, acked=${acked.size} ${stderr.slice(0,800)}`);
        await sleep(10);
      }
    },
    start() {
      const opts = process.env.ACK_CONSTRAINED === '1' ? ['--no-opt', '--no-sparkplug', '--no-maglev', '--max-old-space-size=48'] : [];
      child = spawn(process.execPath, [...opts, join(root, 'home/main.mjs')], { cwd: dir, stdio:['ignore','ignore','pipe'],
        env: { PATH:dir + ':/usr/bin:/bin', HOME:dir, AIM_HOME_DIR:dir, AIM_WORK_DIR:dir, AIM_KEY_NS:'bench',
          ...(tls ? { NODE_EXTRA_CA_CERTS:join(dir, 'loopback.pem') } : {}),
          AIM_RELAY:(tls ? 'https' : 'http') + '://127.0.0.1:' + relay.address().port, AIM_AGENTS:agent ? 'local' : ',', AIM_PORT:'0',
          AIM_POLL_MS:'120000', AIM_NO_MCP_AUTOCONFIG:'1', AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1',
          AIM_PROJECTS_IDLE_SYNC:'0', AIM_SELFTEST:'0' } });
      child.stderr.on('data', b => { stderr += b; });
    },
    async stop() {
      if (child && child.exitCode === null && !child.signalCode) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      ws?.destroy();
    }
  };
  const relay = (tls ? createSecureServer : createServer)(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {ok:true, homes:[], tasks:[]}, call;
    if (req.url === '/v2/inbox') {
      state.firstPoll ??= performance.now();
      state.polls++;
      body = { messages:messages.filter(m => !acked.has(m.id)).slice(0, 100) };
    } else if (req.url === '/v2/identity/test') {
      state.identities++;
      if (state.directoryDown) return res.writeHead(503).end('{"error":"directory unavailable"}');
      body = {identity_key:identity.pub, homes:[{home_id:'other', cert}]};
    } else if (req.url === '/v2/invite/create') {
      state.inviteRequests++;
      await state.inviteGate;
      body = {code:'local-fixture'};
    } else if (req.url === '/v2/ack') {
      const ids = JSON.parse(Buffer.concat(chunks)).ids;
      call = {at:performance.now(), ids, persisted:inspect && JSON.parse(read('handled.json') || '[]')};
      calls.push(call);
      res.once('close', () => { if (!res.writableEnded) call.aborted = true; });
      if (state.drop) return req.socket.destroy();
      if (state.ackGate) await state.ackGate;
    } else if (req.url === '/v2/send') {
      sends.push(JSON.parse(Buffer.concat(chunks)));
    }
    const ms = call ? ackDelay : delay;
    if (ms) await sleep(ms);
    if (call) for (const id of call.ids) acked.add(id);
    res.end(JSON.stringify(body));
    if (call) call.end = performance.now();
  });
  // Exercise the daemon's real startup poll, then signal redeliveries explicitly.
  relay.on('upgrade', (req, socket) => {
    ws = socket;
    socket.on('error', error => { if (error.code !== 'ECONNRESET') throw error; });
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  try {
    if (tls) {
      // Only the child trusts this ephemeral loopback certificate.
      const key = join(dir, 'loopback-key.pem'), cert = join(dir, 'loopback.pem');
      execFileSync('openssl', ['req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048', '-keyout', key,
        '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], {stdio:'ignore'});
      relay.setSecureContext({key:readFileSync(key), cert:readFileSync(cert)});
    }
    mkdirSync(join(dir, 'secrets'));
    write('secrets/bench.json', JSON.stringify({handle:'test', api_token:'fake',
      home:{handle:'test', home_id:'local', home_token:'fake', device, agents:[]}}));
    write('security', '#!/bin/sh\ncase "$1:$5" in\nfind-generic-password:bench) /bin/cat "$HOME/secrets/bench.json";;\nfind-generic-password:*) exit 44;;\n*) exit 0;;\nesac\n', {mode:0o755});
    if (agent) {
      mkdirSync(join(dir, 'queue/local'), {recursive:true});
      write('queue/local/canary-state.json', JSON.stringify({ok:true, at:Date.now()}));
    }
    write('threads.jsonl', Array.from({length:rows}, (_, i) => JSON.stringify({id:'m' + (rows - i - 1),
      thread:'local', from:'@test/remote', to:'@test/local', text:'sample', at:Date.now(), status:'sent'})).join('\n') + '\n');
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    return await run(state);
  } finally {
    await state.stop();
    relay.close();
    relay.closeAllConnections();
    rmSync(dir, { recursive:true, force:true });
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const [count = 100, ackDelay = 100, delay = 0, runs = 3, rows = 100] = process.argv.slice(2).map(Number);
  assert.ok([count, ackDelay, delay, runs, rows].every(Number.isInteger) && count > 0 && count <= 100 &&
    ackDelay >= 0 && delay >= 0 && runs > 0 && rows >= count);
  const samples = [];
  for (let i = 0; i < runs; i++) {
    await withHome(async s => {
      s.receipts(count);
      s.start();
      await s.until(() => s.acked.size === count, 60000);
      const first = s.calls[0].at, end = Math.max(...s.calls.map(c => c.end));
      const delivered = new Set(s.read('threads.jsonl').trim().split('\n').map(line => JSON.parse(line))
        .filter(m => (m.patch || m).status === 'delivered').map(m => m.id));
      assert.equal(delivered.size, count);
      samples.push({requests:s.calls.length, identities:s.identities, delivered:delivered.size,
        ackMs:+(end - first).toFixed(2), pollToLastResponseMs:+(end - s.firstPoll).toFixed(2)});
    }, { ackDelay, delay, rows, root:resolve('.'), inspect:false });
  }
  console.log(JSON.stringify({count, ackDelay, delay, rows, constrained:process.env.ACK_CONSTRAINED === '1', samples}));
}
