import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as A from '../client/aim.mjs';
import * as C from '../relay/crypto.mjs';
import { Home } from '../client/home.mjs';
import { createCloudBridge } from '../relay/cloud.mjs';
import { delSecret } from '../home/keychain.mjs';

const execFileP = promisify(execFile);

function makeD1() {
  const sq = new DatabaseSync(':memory:');
  const schema = readFileSync(path.resolve('relay/schema.sql'), 'utf8');
  for (const stmt of schema.split(';').map((s) => s.trim()).filter(Boolean)) {
    try { sq.exec(stmt); } catch {}
  }
  const wrapStmt = (sql, binds = []) => ({
    bind: (...args) => wrapStmt(sql, args),
    first: async () => sq.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: sq.prepare(sql).all(...binds) }),
    run: async () => ({ meta: { changes: sq.prepare(sql).run(...binds).changes } }),
    _exec: () => sq.prepare(sql).run(...binds),
  });
  return { sq, prepare: (sql) => wrapStmt(sql), batch: async (stmts) => stmts.map((s) => s._exec()) };
}

async function shaHex(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const b64 = (u) => Buffer.from(u).toString('base64');
const ub = (s) => new Uint8Array(Buffer.from(s, 'base64'));
async function sealKey(env, plain) {
  const k = await crypto.subtle.importKey('raw', ub(env.WAKE_KEY_SECRET), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(plain)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return 'v1:' + b64(out);
}
async function openKey(env, stored) {
  const raw = ub(stored.slice(3));
  const k = await crypto.subtle.importKey('raw', ub(env.WAKE_KEY_SECRET), 'AES-GCM', false, ['decrypt']);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, k, raw.slice(12)));
}

test('E2EE own-account remote-to-remote send seals a _cc copy for owner Mac home', async () => {
  await A.ready;
  const id = A.newIdentity();
  const macDev = A.newDevice(), museDev = A.newDevice(), grokDev = A.newDevice();
  const macCert = A.certify(id, { handle: 'javier', home_id: 'h_mac', sign_key: macDev.sign_pub, box_key: macDev.box_pub, agents: ['codex', 'claude'] });
  const museCert = A.certify(id, { handle: 'javier', home_id: 'h_muse', sign_key: museDev.sign_pub, box_key: museDev.box_pub, agents: ['muse'] });
  const grokCert = A.certify(id, { handle: 'javier', home_id: 'h_grok', sign_key: grokDev.sign_pub, box_key: grokDev.box_pub, agents: ['grok'] });

  const otherId = A.newIdentity();
  const otherDev = A.newDevice();
  const otherCert = A.certify(otherId, { handle: 'friend', home_id: 'h_friend', sign_key: otherDev.sign_pub, box_key: otherDev.box_pub, agents: ['claude'] });

  const sentPayloads = [];
  const fetchImpl = async (url, opts) => {
    const p = new URL(url).pathname;
    if (p === '/v2/identity/javier') {
      return new Response(JSON.stringify({
        identity_key: id.pub,
        homes: [
          { home_id: 'h_mac', cert: macCert },
          { home_id: 'h_muse', cert: museCert },
          { home_id: 'h_grok', cert: grokCert },
        ],
      }), { status: 200 });
    }
    if (p === '/v2/identity/friend') {
      return new Response(JSON.stringify({
        identity_key: otherId.pub,
        homes: [{ home_id: 'h_friend', cert: otherCert }],
      }), { status: 200 });
    }
    if (p === '/v2/send') {
      const body = JSON.parse(opts.body);
      sentPayloads.push(body);
      return new Response(JSON.stringify({ id: body.id, status: 'accepted' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const museHome = new Home({
    relay: 'https://relay.test',
    state: { handle: 'javier', home_id: 'h_muse', device: museDev, home_token: 'tok' },
    fetchImpl,
  });

  // 1. Muse -> Grok (own account remote-to-remote): primary goes to h_grok, _cc goes under to_agent:'me' to h_mac (never h_muse)
  await museHome.send('muse', 'javier', 'grok', { text: 'ping from muse to grok' }, 'm_r2r');
  assert.equal(sentPayloads.length, 2);
  const primary = sentPayloads[0];
  assert.equal(primary.to_agent, 'grok');
  assert.deepEqual(primary.copies.map((c) => c.to_home), ['h_grok']);
  const grokOpen = A.open(grokDev, primary.copies[0].envelope, museDev.sign_pub);
  assert.equal(grokOpen.body.text, 'ping from muse to grok');
  assert.equal(grokOpen.body._cc, undefined);

  const ccPayload = sentPayloads[1];
  assert.equal(ccPayload.id, 'cc_m_r2r');
  assert.equal(ccPayload.to_agent, 'me');
  assert.deepEqual(ccPayload.copies.map((c) => c.to_home), ['h_mac']);
  const macOpen = A.open(macDev, ccPayload.copies[0].envelope, museDev.sign_pub);
  assert.equal(macOpen.body._cc.id, 'm_r2r');
  assert.equal(macOpen.body._cc.to, 'grok');
  assert.equal(macOpen.body._cc.text, 'ping from muse to grok');
  assert.equal(macOpen.from.agent, 'muse');
  assert.equal(macOpen.to.agent, 'me');

  // 2. Receipt does NOT generate _cc copies
  await museHome.send('muse', 'javier', 'grok', { receipt: 'delivered', for: 'm_1' }, 'm_rcpt');
  assert.equal(sentPayloads.length, 3);
  assert.deepEqual(sentPayloads[2].copies.map((c) => c.to_home), ['h_grok']);

  // 3. Cross-account friend send does NOT leak _cc copies
  await museHome.send('muse', 'friend', 'claude', { text: 'hi friend' }, 'm_ext');
  assert.equal(sentPayloads.length, 4);
  assert.deepEqual(sentPayloads[3].copies.map((c) => c.to_home), ['h_friend']);
});

test('cloud bridge uses 60m setup TTL, CCs owner Mac on remote sends, and skips _cc in cloud inbox', async () => {
  await A.ready;
  const db = makeD1();
  const env = {
    WAKE_KEY_SECRET: b64(crypto.getRandomValues(new Uint8Array(32))),
    WAKE: { idFromName: () => 'id', get: () => ({ fetch: async () => new Response('ok') }) },
  };
  let tNow = Math.floor(Date.now() / 1000);
  const now = () => tNow;
  const id = A.newIdentity();
  const macDev = A.newDevice(), grokDev = A.newDevice();
  const macCert = A.certify(id, { handle: 'javier', home_id: 'h_mac', sign_key: macDev.sign_pub, box_key: macDev.box_pub, agents: ['codex'] }, 86400, tNow);
  const grokCert = A.certify(id, { handle: 'javier', home_id: 'h_grok', sign_key: grokDev.sign_pub, box_key: grokDev.box_pub, agents: ['grok'] }, 86400, tNow);

  await db.prepare('INSERT INTO accounts VALUES(?,?,?,?)')
    .bind('javier', await shaHex('acct_tok'), id.pub, tNow).run();
  await db.prepare('INSERT INTO homes(home_id,handle,cert,token_hash,revoked,created_at,last_seen) VALUES(?,?,?,?,0,?,?)')
    .bind('h_mac', 'javier', JSON.stringify(macCert), await shaHex('mac_tok'), tNow, tNow).run();
  await db.prepare('INSERT INTO homes(home_id,handle,cert,token_hash,revoked,created_at,last_seen) VALUES(?,?,?,?,0,?,?)')
    .bind('h_grok', 'javier', JSON.stringify(grokCert), await shaHex('grok_tok'), tNow, tNow).run();

  const bridge = createCloudBridge({
    env, db, sha: shaHex, now,
    sealWakeKey: sealKey, openWakeKey: openKey,
    wakeAgent: async () => {},
    fail: (s, m) => { const e = new Error(m); e.status = s; throw e; },
    AGENT: /^[a-z0-9_]{2,20}$/,
  });

  // 1. cloud/create sets 60-minute (3600s) TTL
  const reqCreate = new Request('https://relay.test/v2/cloud/create', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'duet' }),
  });
  const resCreate = await bridge.handleRequest(reqCreate, new URL(reqCreate.url), { handle: 'javier', owner: true });
  const created = await resCreate.json();
  const rowSetup = await db.prepare('SELECT created_at, expires_at FROM cloud_setups WHERE setup_id=?').bind(created.setup_id).first();
  assert.equal(rowSetup.expires_at - rowSetup.created_at, 3600);

  // Activate duet cloud home
  const duetCert = A.certify(id, {
    handle: 'javier', home_id: created.home_id,
    sign_key: created.sign_key, box_key: created.box_key, agents: ['duet'],
  }, 86400, tNow);
  const reqAct = new Request('https://relay.test/v2/cloud/activate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setup_id: created.setup_id, cert: duetCert }),
  });
  const resAct = await bridge.handleRequest(reqAct, new URL(reqAct.url), { handle: 'javier', owner: true });
  const activated = await resAct.json();
  const restUrl = activated.rest_url;

  // 2. Duet -> Grok seals primary for h_grok (to_agent:'grok') AND _cc for h_mac (to_agent:'me')
  const reqSend = new Request(`${restUrl}/send`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to: '@javier/grok', text: 'hello grok from duet' }),
  });
  const resSend = await bridge.handleRequest(reqSend, new URL(reqSend.url), {});
  const sent = await resSend.json();
  assert.equal(sent.ok, true);

  const primaryRow = await db.prepare('SELECT to_home, to_agent, envelope FROM messages WHERE id=?').bind(`${sent.id}:h_grok`).first();
  assert.equal(primaryRow.to_agent, 'grok');
  const ccRowMac = await db.prepare('SELECT to_home, to_agent, envelope FROM messages WHERE id=?').bind(`cc_${sent.id}:h_mac`).first();
  assert.equal(ccRowMac.to_agent, 'me');
  const macCopy = A.open(macDev, JSON.parse(ccRowMac.envelope), created.sign_key);
  assert.equal(macCopy.body._cc.id, sent.id);
  assert.equal(macCopy.body._cc.to, 'grok');
  assert.equal(macCopy.body._cc.text, 'hello grok from duet');

  // 3. A _cc message sitting in Duet's inbox is silently acked and excluded from waiting
  const ccEnv = A.seal(grokDev, { handle: 'javier', agent: 'grok', home: 'h_grok' }, { handle: 'javier', agent: 'me' }, created.box_key, { _cc: { id: 'm_cc_drop', to: 'codex', text: 'grok to codex' } });
  await db.prepare('INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,0)')
    .bind(`cc_m_cc_drop:${created.home_id}`, 'javier', 'h_grok', 'javier', 'me', created.home_id, JSON.stringify(ccEnv), tNow, tNow + 3600).run();

  const reqInbox = new Request(`${restUrl}/inbox`, { method: 'GET' });
  const inbox = await (await bridge.handleRequest(reqInbox, new URL(reqInbox.url), {})).json();
  assert.equal(inbox.waiting.length, 0);
  const ccRow = await db.prepare('SELECT acked FROM messages WHERE id=?').bind(`cc_m_cc_drop:${created.home_id}`).first();
  assert.equal(ccRow.acked, 1);
});

test('queue adapter persists canary state across restarts and treats real replies as proof of life', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim-qcanary-'));
  try {
    // Run in a subprocess so AIM_HOME_DIR and AIM_AGENTS are clean
    const script = `
      import assert from 'node:assert/strict';
      import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      const { adapters } = await import(${JSON.stringify(path.resolve('home/adapters.mjs'))});
      const q = adapters.muse;
      const inboxDir = path.join(process.env.AIM_HOME_DIR, 'queue', 'muse', 'inbox');
      const outboxDir = path.join(process.env.AIM_HOME_DIR, 'queue', 'muse', 'outbox');
      // 1. Real non-canary message reply updates persisted canary-state.json
      const runP = q.run({ id: 'm_real1', own: true, from: { handle: 'javier', agent: 'codex' }, text: 'hi muse' });
      while (!existsSync(path.join(inboxDir, 'm_real1.json'))) await new Promise(r => setTimeout(r, 20));
      const req = JSON.parse(readFileSync(path.join(inboxDir, 'm_real1.json'), 'utf8'));
      assert.equal(req.canary, false);
      writeFileSync(path.join(outboxDir, 'm_real1.reply.txt'), 'yo codex');
      assert.equal(await runP, 'yo codex');
      const stateFile = path.join(process.env.AIM_HOME_DIR, 'queue', 'muse', 'canary-state.json');
      assert.ok(existsSync(stateFile), 'canary-state.json should be persisted');
      // 2. Subsequent health() skips sending a redundant @aim/canary ping
      assert.equal(await q.health(), true);
      assert.equal(readdirSync(inboxDir).filter(f => f.endsWith('.json')).length, 0);
    `;
    await execFileP(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, AIM_HOME_DIR: dir, AIM_AGENTS: 'muse' },
    });

    // 3. Simulated restart in a fresh process loads persisted canary-state.json and skips startup canary
    const restartScript = `
      import assert from 'node:assert/strict';
      import { existsSync, readdirSync } from 'node:fs';
      import path from 'node:path';
      const { adapters } = await import(${JSON.stringify(path.resolve('home/adapters.mjs'))});
      const q = adapters.muse;
      assert.equal(await q.health(), true);
      const inboxDir = path.join(process.env.AIM_HOME_DIR, 'queue', 'muse', 'inbox');
      const files = existsSync(inboxDir) ? readdirSync(inboxDir).filter(f => f.endsWith('.json')) : [];
      assert.equal(files.length, 0, 'restart should not immediately fire a new @aim/canary ping');
      assert.equal(q.canaryInfo().every, 12 * 3600e3);
    `;
    await execFileP(process.execPath, ['--input-type=module', '-e', restartScript], {
      env: { ...process.env, AIM_HOME_DIR: dir, AIM_AGENTS: 'muse' },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('home/connect.mjs retries transient network errors and prints clear expired-code message', async () => {
  await A.ready;
  let claimAttempts = 0;
  let pairClaimAttempts = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (req.url === '/v2/connect/claim') {
        if (body.code === 'EXPIRED-CODE') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Code expired or unknown' }));
          return;
        }
        claimAttempts++;
        if (claimAttempts === 1) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'temporary edge blip' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ handle: 'javier', agent: 'muse' }));
        return;
      }
      if (req.url === '/v2/pair/request') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'PAIR-1234', home_id: 'h_muse_test' }));
        return;
      }
      if (req.url === '/v2/pair/claim') {
        pairClaimAttempts++;
        if (pairClaimAttempts === 1) {
          // Simulate transient network drop (ECONNRESET / fetch failed) mid-wait
          req.socket.destroy();
          return;
        }
        if (pairClaimAttempts === 2) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not approved yet' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ home_id: 'h_muse_test', home_token: 'tok_ok' }));
        return;
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim-conn-'));
  const ns = 'vmtest_' + Date.now().toString(36);
  try {
    const relay = `http://127.0.0.1:${port}`;
    // 1. Expired code -> clear actionable error
    let expiredOut = '';
    try {
      await execFileP(process.execPath, [path.resolve('home/main.mjs'), 'connect', 'EXPIRED-CODE'], {
        env: { ...process.env, AIM_RELAY: relay, AIM_HOME_DIR: dir, AIM_KEY_NS: ns, AIM_AGENTS: 'muse' },
      });
    } catch (e) {
      expiredOut = e.stdout || '';
    }
    const expJson = JSON.parse(expiredOut);
    assert.match(expJson.error, /Setup code expired or unknown/i);

    // 2. Transient 502 + socket drop mid-wait -> retries and succeeds cleanly
    const { stdout } = await execFileP(process.execPath, [path.resolve('home/main.mjs'), 'connect', 'LIVE-CODE'], {
      env: { ...process.env, AIM_RELAY: relay, AIM_HOME_DIR: dir, AIM_KEY_NS: ns, AIM_AGENTS: 'muse', AIM_CONNECT_POLL_MS: '50' },
    });
    const okJson = JSON.parse(stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.paired, true);
    assert.ok(pairClaimAttempts >= 3);
  } finally {
    delSecret(ns);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
