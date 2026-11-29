// Stress & chaos test suite:
// 1. Keychain chaos on phoneChannel (startup timeout must not crash daemon; self-recovers on next tick).
// 2. Real stdio home/mcp.mjs with broken Keychain: zero-Keychain api.json auth, TCC attachment staging into outbox-files, 20 concurrent calls, clean exit on stdin EOF.
// 3. High-concurrency relay + multi-home + Cloud + encrypted blob + concurrent cron stress test (50 E2E msgs + 10 blobs).
// 4. Thread store 2,600-line compaction + truncated-crash-line recovery test.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';
import * as C from '../relay/crypto.mjs';
import { phoneChannel } from '../home/phone.mjs';
import { createThreads } from '../home/threads.mjs';

test('chaos: phoneChannel survives startup Keychain timeout without crashing and self-recovers when Keychain returns', async () => {
  let failStore = true;
  const logs = [];
  let savedCfg = { chan: 'ch_test123456789012', token: 'tok', k: Buffer.alloc(32, 3).toString('base64url'), after: 0, cred: { id: 'c1', pub: 'p1', count: 0 } };
  const fakeHome = { api: async () => ({ msgs: [] }) };

  const pc = phoneChannel({
    relay: 'https://relay.example',
    store: {
      get: () => {
        if (failStore) throw new Error('Could not read MIM secret "mac_phone" from the login Keychain (timed out).');
        return savedCfg;
      },
      set: (v) => { savedCfg = v; },
      del: () => { savedCfg = null; },
    },
    getHome: () => fakeHome,
    held: () => [],
    decide: async () => [200, { ok: true }],
    log: (e) => logs.push(e),
    every: 60000,
  });
  try {
    assert.equal(pc.state(), null, 'starts safely with null state when Keychain timed out');
    assert.ok(logs.some((l) => l.outcome === 'phone_store_error'), 'logs phone_store_error instead of crashing');

    // Keychain recovers -> next tick loads phone config cleanly.
    failStore = false;
    await pc.tick();
    assert.deepEqual(pc.state(), { enrolled: true }, 'self-recovers enrolled state on tick after Keychain returns');
  } finally {
    pc.stop();
  }
});

test('stress: real stdio MCP server uses api.json with zero Keychain calls, stages attachments, handles 20 concurrent calls, and exits cleanly on EOF', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimmcp-stress-'));
  const binDir = mkdtempSync(path.join(os.tmpdir(), 'aimmcp-bin-'));
  const srcFile = path.join(dir, 'quarterly-report.md');
  writeFileSync(srcFile, '# Report\nAll systems go.\n');

  // Poison `security` binary so ANY Keychain call fails immediately and gets recorded.
  const kcLog = path.join(binDir, 'kc.log');
  const secStub = path.join(binDir, 'security');
  writeFileSync(secStub, `#!/bin/sh\necho "KC_CALLED $*" >> "${kcLog}"\nexit 99\n`);
  chmodSync(secStub, 0o755);

  const token = 'tok_' + randomBytes(16).toString('hex');
  const receivedSends = [];
  const receivedReacts = [];
  const server = http.createServer(async (req, res) => {
    const authOk = req.headers['x-aim-token'] === token;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!authOk) return send(401, { error: 'bad token' });
    if (req.url === '/api/status') return send(200, { ok: true, connected: true });
    if (req.url === '/api/send') { receivedSends.push(body); return send(200, { ok: true, id: 'm_staged1' }); }
    if (req.url === '/api/react') { receivedReacts.push(body); return send(200, { ok: true, id: body.id, emoji: body.emoji }); }
    if (req.url?.startsWith('/api/threads/')) return send(200, { thread: 'agy', messages: [{ id: 'm_prev', from: '@ian/me', to: '@ian/agy', text: 'check build', at: Date.now(), status: 'replied' }] });
    return send(404, { error: 'not found' });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  writeFileSync(path.join(dir, 'api.json'), JSON.stringify({ port, token }), { mode: 0o600 });

  const mcpPath = new URL('../home/mcp.mjs', import.meta.url).pathname;
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, PATH: binDir + ':' + process.env.PATH, AIM_HOME_DIR: dir, AIM_MCP_AGENT: 'agy', AIM_KEY_NS: 'mac' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const fn = pending.get(msg.id);
      if (fn) { pending.delete(msg.id); fn(msg); }
    }
  });
  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`RPC ${id} (${method}) timed out`)), 5000);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await rpc(1, 'initialize');
    assert.equal(init.result.serverInfo.name, 'aim');

    // 1. Send with attachment -> staged into <dir>/outbox-files/ with original file_name preserved.
    const sendRes = await rpc(2, 'tools/call', { name: 'aim_send', arguments: { to: '@ian/grok', text: 'report attached', file: srcFile } });
    const sendParsed = JSON.parse(sendRes.result.content[0].text);
    assert.equal(sendParsed.ok, true);
    assert.equal(receivedSends.length, 1);
    assert.equal(receivedSends[0].file_name, 'quarterly-report.md');
    assert.ok(receivedSends[0].file.startsWith(path.join(dir, 'outbox-files') + path.sep), 'attachment must be staged in outbox-files');
    assert.equal(readFileSync(receivedSends[0].file, 'utf8'), '# Report\nAll systems go.\n');

    // 2. aim_inbox returns recent_thread without hitting Keychain.
    const inboxRes = await rpc(3, 'tools/call', { name: 'aim_inbox', arguments: {} });
    const inboxParsed = JSON.parse(inboxRes.result.content[0].text);
    assert.equal(inboxParsed.recent_thread.length, 1);
    assert.equal(inboxParsed.recent_thread[0].text, 'check build');

    // 3. Blast 20 concurrent aim_react calls over stdio.
    const reactCalls = Array.from({ length: 20 }, (_, i) =>
      rpc(100 + i, 'tools/call', { name: 'aim_react', arguments: { id: 'm_' + i, emoji: '👍' } })
    );
    const reactResults = await Promise.all(reactCalls);
    assert.equal(reactResults.every((r) => JSON.parse(r.result.content[0].text).ok === true), true);
    assert.equal(receivedReacts.length, 20);

    // Confirm Keychain was NEVER touched!
    assert.equal(existsSync(kcLog), false, 'MCP hot path must never invoke macOS security/Keychain');

    // 4. Close stdin -> MCP process must exit cleanly within 1.5s (no zombies/orphans).
    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('MCP server did not exit on stdin EOF')), 1500);
      child.once('exit', (code) => { clearTimeout(t); resolve(code); });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('stress: 50 concurrent E2E messages + 10 encrypted blobs + Cloud agent + concurrent cron cleanup with 0 drops or corruption', async () => {
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    outboundService: async () => new Response('ok', { status: 200 }),
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake' },
    bindings: { TEST_SIGNIN: '1', TEST_OPEN_ALL: '1', SIGNUP_PER_HOUR: '1000', WAKE_KEY_SECRET: Buffer.alloc(32, 5).toString('base64') },
  }));
  try {
    const db = await mf.getD1Database('DB');
    const schema = await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8');
    for (const st of schema.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(st).run();
    const f = (u, o) => mf.dispatchFetch(u, o);
    const relay = 'http://relay';
    await A.ready;

    const identity = A.newIdentity();
    const signup = await (await f(relay + '/v2/signup', { method: 'POST', body: JSON.stringify({ handle: 'ian', identity_key: identity.pub }) })).json();
    const pair = async (agents) => {
      const h = new Home({ relay, fetchImpl: f });
      const code = await h.requestPairing('ian', agents);
      await Home.approve({ relay, accountToken: signup.account_token, identity, handle: 'ian', code, fetchImpl: f });
      await h.claim();
      return h;
    };
    const mac = await pair(['codex', 'claude', 'agy']);
    const grok = await pair(['grok']);
    const muse = await pair(['muse']);

    // Provision a Cloud Home (duet) too.
    const c1 = await (await f(relay + '/v2/cloud/create', { method: 'POST', headers: { authorization: 'Bearer ' + signup.account_token, 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'duet' }) })).json();
    const duetCert = A.certify(identity, { handle: 'ian', home_id: c1.home_id, sign_key: c1.sign_key, box_key: c1.box_key, agents: ['duet'] });
    const c2 = await (await f(relay + '/v2/cloud/activate', { method: 'POST', headers: { authorization: 'Bearer ' + signup.account_token, 'content-type': 'application/json' }, body: JSON.stringify({ setup_id: c1.setup_id, code: c1.code, cert: duetCert }) })).json();
    assert.equal(c2.ok, true);

    // 1. Blast 25 concurrent Mac -> Grok + 25 concurrent Grok -> Mac + 10 encrypted blobs + cron concurrently!
    const expectedBlobs = new Map();
    const blobJobs = Array.from({ length: 10 }, async (_, i) => {
      const payload = randomBytes(16384);
      const hash = createHash('sha256').update(payload).digest('hex');
      const att = await mac.attach('ian', `blob_${i}.bin`, payload);
      expectedBlobs.set(att.blob, hash);
      return mac.send('me', 'ian', 'grok', { text: `blob msg ${i}`, attachment: att });
    });
    const macToGrok = Array.from({ length: 20 }, (_, i) => mac.send('me', 'ian', 'grok', { text: `m2g_${i}` }));
    const grokToMac = Array.from({ length: 20 }, (_, i) => grok.send('grok', 'ian', 'claude', { text: `g2m_${i}` }));
    const duetToMac = Array.from({ length: 10 }, (_, i) =>
      f(c2.rest_url + '/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: '@ian/claude', text: `d2m_${i}` }) }).then((r) => r.json())
    );
    const worker = await mf.getWorker();
    await Promise.all([...blobJobs, ...macToGrok, ...grokToMac, ...duetToMac, worker.scheduled({ cron: '* * * * *' })]);

    // 2. Drain Grok inbox -> must receive all 30 (20 text + 10 blob) messages with zero rejections & byte-exact blobs!
    const grokBox = await grok.inbox();
    assert.equal(grokBox.rejected.length, 0, 'zero rejected envelopes on Grok');
    assert.equal(grokBox.messages.length, 30, 'all 30 Mac->Grok messages delivered');
    let verifiedBlobs = 0;
    for (const m of grokBox.messages) {
      if (m.body.attachment) {
        const plain = await grok.fetchFile(m.body.attachment);
        const gotHash = createHash('sha256').update(plain).digest('hex');
        assert.equal(gotHash, expectedBlobs.get(m.body.attachment.blob), 'decrypted blob must match original SHA-256');
        verifiedBlobs++;
      }
    }
    assert.equal(verifiedBlobs, 10);
    await grok.ack(grokBox.messages.map((m) => m.id));

    // 3. Drain Mac inbox -> must receive all 30 (20 Grok + 10 Duet) messages with zero rejections!
    const macBox = await mac.inbox();
    assert.equal(macBox.rejected.length, 0, 'zero rejected envelopes on Mac');
    assert.equal(macBox.messages.length, 30, 'all 30 Grok+Duet->Mac messages delivered');
    await mac.ack(macBox.messages.map((m) => m.id));

    // 4. Muse (single-agent worker VM) must have received ZERO _cc spam!
    const museBox = await muse.inbox();
    assert.equal(museBox.messages.length, 0, 'muse must never receive _cc spam under high traffic');

    // 5. Zero unacked messages remain in D1.
    const unacked = (await db.prepare('SELECT COUNT(*) n FROM messages WHERE acked=0').first()).n;
    assert.equal(unacked, 0);
  } finally {
    await mf.dispose();
  }
});

test('stress: threads store survives 2,600-line compaction + corrupt truncated crash line without data loss', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimthr-stress-'));
  try {
    const store = createThreads({ dir, handle: 'ian' });
    for (let i = 0; i < 2600; i++) {
      store.append({
        id: `m_${i}`,
        from: i % 2 === 0 ? '@ian/me' : '@ian/claude',
        to: i % 2 === 0 ? '@ian/claude' : '@ian/me',
        text: `stress message #${i}`,
        status: 'replied',
        session_id: i === 2599 ? '11111111-1111-4111-8111-111111111111' : undefined,
        workdir: i === 2599 ? '/tmp/projects' : undefined,
        at: 1000 + i,
      });
    }
    store.toggleReaction('m_2599', { emoji: '🔥', from: '@ian/me' });

    // Simulate power loss mid-write by appending a truncated invalid JSON line.
    appendFileSync(path.join(dir, 'threads.jsonl'), '{"id":"m_corrupt","text":"cut off mid-wr');

    // Reload from disk: must cleanly recover newest 2,000 messages + reaction + session_id + workdir.
    const reloaded = createThreads({ dir, handle: 'ian' });
    assert.equal(reloaded.getById('m_0'), null, 'compaction pruned oldest messages past 2,000');
    const latest = reloaded.getById('m_2599');
    assert.ok(latest);
    assert.equal(latest.session_id, '11111111-1111-4111-8111-111111111111');
    assert.equal(latest.workdir, '/tmp/projects');
    assert.equal(latest.reactions?.[0]?.emoji, '🔥');
    assert.equal(reloaded.getById('m_corrupt'), null, 'corrupt trailing line safely ignored');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
