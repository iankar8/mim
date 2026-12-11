import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';
import { classifyAgentError } from '../home/adapters.mjs';
import { sanitizeNoticeAction } from '../home/proactive.mjs';
import { setSecret, delSecret } from '../home/keychain.mjs';
import { runOnce } from '../home/once-core.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

/**
 * Minimal in-process mock relay speaking the exact /v2/* wire protocol (with real E2E certs & envelopes).
 * Captures telemetry (/v2/t), tasks, acks, cloud activations, and lets tests inject cert_warning,
 * delivery_alerts, and expired-cert sender messages.
 */
async function createMockRelay() {
  await A.ready;
  const identity = A.newIdentity();
  const handle = `test_${randomBytes(4).toString('hex')}`;
  const accountToken = 'acct_' + randomBytes(12).toString('hex');

  const macDevice = A.newDevice();
  const vmDevice = A.newDevice();
  const expiredDevice = A.newDevice();
  const macHomeId = 'h_mac_' + randomBytes(6).toString('hex');
  const vmHomeId = 'h_vm_' + randomBytes(6).toString('hex');
  const expiredHomeId = 'h_exp_' + randomBytes(6).toString('hex');
  const macToken = 'ht_mac_' + randomBytes(12).toString('hex');
  const vmToken = 'ht_vm_' + randomBytes(12).toString('hex');

  const nowS = Math.floor(Date.now() / 1000);
  const certs = new Map([
    [macHomeId, A.certify(identity, { handle, home_id: macHomeId, sign_key: macDevice.sign_pub, box_key: macDevice.box_pub, agents: ['claude'] }, 86400, nowS)],
    [vmHomeId, A.certify(identity, { handle, home_id: vmHomeId, sign_key: vmDevice.sign_pub, box_key: vmDevice.box_pub, agents: ['grok'] }, 30 * 86400, nowS)],
    // Expired 2 hours ago
    [expiredHomeId, A.certify(identity, { handle, home_id: expiredHomeId, sign_key: expiredDevice.sign_pub, box_key: expiredDevice.box_pub, agents: ['stale'] }, 3600, nowS - 10800)],
  ]);

  const tokenToHome = new Map([
    [macToken, macHomeId],
    [vmToken, vmHomeId],
  ]);

  const queues = new Map([
    [macHomeId, []],
    [vmHomeId, []],
  ]);
  const ackedIds = new Set();
  const tasks = new Map();
  const closedTaskIds = [];
  const failedTasks = [];
  const telemetry = [];
  const cloudActivated = [];
  const nextInboxExtras = new Map(); // homeId -> { cert_warning, delivery_alerts }

  function homeForReq(req) {
    const auth = String(req.headers.authorization || '');
    const tok = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    return tokenToHome.get(tok) || null;
  }

  function readBody(req) {
    return new Promise((res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const s = Buffer.concat(chunks).toString('utf8').trim();
        try { res(s ? JSON.parse(s) : {}); } catch { res({}); }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (u.pathname === '/v2/t' && req.method === 'POST') {
      const b = await readBody(req);
      telemetry.push(b);
      return json(200, { ok: true });
    }

    if (u.pathname === `/v2/identity/${handle}` && req.method === 'GET') {
      const homes = [];
      for (const [hid, cert] of certs.entries()) {
        homes.push({ home_id: hid, cert });
      }
      return json(200, { handle, identity_key: identity.pub, homes });
    }

    if (u.pathname === '/v2/homes' && req.method === 'GET') {
      const inc = u.searchParams.get('include_certs') === '1';
      const homes = [...certs.entries()].map(([hid, cert]) => ({
        home_id: hid,
        agents: cert.payload.agents,
        last_seen: Math.floor(Date.now() / 1000),
        on_demand: hid !== macHomeId,
        ...(inc ? { cert } : {}),
      }));
      return json(200, { homes });
    }

    if (u.pathname === '/v2/friends' && req.method === 'GET') {
      return json(200, { friends: [] });
    }

    if (u.pathname === '/v2/home/cert' && req.method === 'POST') {
      const b = await readBody(req);
      if (b?.cert?.payload?.home_id) certs.set(b.cert.payload.home_id, b.cert);
      return json(200, { ok: true });
    }

    if (u.pathname === '/v2/send' && req.method === 'POST') {
      const fromHome = homeForReq(req);
      if (!fromHome) return json(401, { error: 'unauthorized' });
      const b = await readBody(req);
      for (const cp of b.copies || []) {
        const q = queues.get(cp.to_home);
        if (q) {
          q.push({
            id: b.id,
            from_handle: handle,
            from_home: fromHome,
            to_agent: b.to_agent,
            envelope: cp.envelope,
          });
        }
      }
      return json(200, { ok: true, id: b.id, status: 'accepted' });
    }

    if (u.pathname === '/v2/inbox' && req.method === 'GET') {
      const hid = homeForReq(req);
      if (!hid) return json(401, { error: 'unauthorized' });
      const msgs = (queues.get(hid) || []).filter((m) => !ackedIds.has(m.id));
      const extras = nextInboxExtras.get(hid) || {};
      return json(200, {
        messages: msgs,
        cert_warning: extras.cert_warning ?? null,
        delivery_alerts: extras.delivery_alerts ?? [],
      });
    }

    if (u.pathname === '/v2/ack' && req.method === 'POST') {
      const b = await readBody(req);
      for (const id of b.ids || []) ackedIds.add(id);
      return json(200, { ok: true });
    }

    if (u.pathname === '/v2/task/create' && req.method === 'POST') {
      const b = await readBody(req);
      tasks.set(b.id, { id: b.id, to_agent: b.to_agent, creator_agent: b.creator_agent, state: 'open', created_at: Math.floor(Date.now() / 1000) });
      return json(200, { ok: true, id: b.id });
    }

    if (u.pathname === '/v2/task/close' && req.method === 'POST') {
      const b = await readBody(req);
      const t = tasks.get(b.id);
      if (t) t.state = 'done';
      closedTaskIds.push(b.id);
      return json(200, { ok: true });
    }

    if (u.pathname === '/v2/task/fail' && req.method === 'POST') {
      const b = await readBody(req);
      const t = tasks.get(b.id);
      if (t) {
        t.state = 'failed';
        t.fail_reason = b.reason || null;
      }
      failedTasks.push(b);
      return json(200, { ok: true });
    }

    if (u.pathname === '/v2/task/list' && req.method === 'GET') {
      return json(200, { tasks: [...tasks.values()] });
    }

    if (u.pathname === '/v2/cloud/create' && req.method === 'POST') {
      const b = await readBody(req);
      const dev = A.newDevice();
      return json(200, {
        setup_id: 'cs_' + randomBytes(6).toString('hex'),
        code: 'ABCD1234',
        home_id: 'h_cloud_' + b.agent,
        sign_key: dev.sign_pub,
        box_key: dev.box_pub,
      });
    }

    if (u.pathname === '/v2/cloud/activate' && req.method === 'POST') {
      const b = await readBody(req);
      cloudActivated.push(b);
      return json(200, {
        ok: true,
        home_id: b.cert?.payload?.home_id || 'h_cloud',
        mcp_url: 'https://relay.example/mcp/tok',
        rest_url: 'https://relay.example/rest/tok',
      });
    }

    return json(404, { error: 'not found: ' + u.pathname });
  });

  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  function enqueueFromVm(toAgent, body, id = 'm_' + randomBytes(8).toString('hex')) {
    const macCert = certs.get(macHomeId);
    const env = A.seal(vmDevice, { handle, agent: 'grok', home: vmHomeId }, { handle, agent: toAgent }, macCert.payload.box_key, body);
    queues.get(macHomeId).push({ id, from_handle: handle, from_home: vmHomeId, to_agent: toAgent, envelope: env });
    return id;
  }

  function enqueueFromExpired(toAgent, body, id = 'm_exp_' + randomBytes(6).toString('hex')) {
    const expiredNow = Math.floor(Date.now() / 1000);
    certs.set(expiredHomeId, A.certify(identity, { handle, home_id: expiredHomeId, sign_key: expiredDevice.sign_pub, box_key: expiredDevice.box_pub, agents: ['stale'] }, 3600, expiredNow - 10800));
    const macCert = certs.get(macHomeId);
    const env = A.seal(expiredDevice, { handle, agent: 'stale', home: expiredHomeId }, { handle, agent: toAgent }, macCert.payload.box_key, body);
    queues.get(macHomeId).push({ id, from_handle: handle, from_home: expiredHomeId, to_agent: toAgent, envelope: env });
    return id;
  }

  return {
    url,
    handle,
    identity,
    accountToken,
    macHomeId,
    vmHomeId,
    macState: { handle, home_id: macHomeId, home_token: macToken, agents: ['claude'], device: macDevice, pins: {} },
    vmState: { handle, home_id: vmHomeId, home_token: vmToken, agents: ['grok'], device: vmDevice, pins: {} },
    queues,
    ackedIds,
    tasks,
    closedTaskIds,
    failedTasks,
    telemetry,
    cloudActivated,
    nextInboxExtras,
    enqueueFromVm,
    enqueueFromExpired,
    close: () => new Promise((res) => server.close(res)),
  };
}

// =========================================================================
// Unit tests
// =========================================================================

test('Fix #4: classifyAgentError classifies queue timeout "grok did not reply in time" as timeout', () => {
  const c = classifyAgentError('grok', new Error('grok did not reply in time'));
  assert.equal(c.code, 'timeout');
  assert.equal(c.retryable, true);
  assert.match(c.copy, /Grok Bot didn't answer in time/i);

  const c2 = classifyAgentError('muse', new Error('muse did not reply in time'));
  assert.equal(c2.code, 'timeout');
  assert.equal(c2.retryable, true);
});

test('Fix #3: ALLOWED_ACTION_ENDPOINTS includes /api/exec-policy', () => {
  const clean = sanitizeNoticeAction({
    label: 'Allow edits',
    endpoint: '/api/exec-policy',
    payload: { agents: 'full' },
  });
  assert.deepEqual(clean, {
    label: 'Allow edits',
    endpoint: '/api/exec-policy',
    payload: { agents: 'full' },
  });

  // Still rejects non-allowlisted endpoints
  assert.equal(sanitizeNoticeAction({ label: 'Nope', endpoint: '/api/evil', payload: {} }), null);
});

test('Fix #2 & #5: once-core.mjs surfaces cert_warning, delivery_alerts, and manual-pickup task note', async () => {
  const relay = await createMockRelay();
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aim-once-test-'));
  const ns = 'test_once_' + randomBytes(4).toString('hex');
  try {
    setSecret(ns, { handle: relay.handle, home: relay.vmState });
    const opts = { relay: relay.url, dir: tmp, ns, agent: 'grok' };

    // 1. Empty inbox omits cert_warning & delivery_alerts
    const empty = await runOnce('inbox', [], opts);
    assert.equal(empty.cert_warning, undefined);
    assert.equal(empty.delivery_alerts, undefined);

    // 2. When relay returns cert_warning & delivery_alerts, once inbox includes both
    const expAt = Math.floor(Date.now() / 1000) + 7200;
    relay.nextInboxExtras.set(relay.vmHomeId, {
      cert_warning: { status: 'expiring_soon', expires_at: expAt, hours_left: 2 },
      delivery_alerts: [
        { id: 'da_slow_1', kind: 'unacked_slow', msg_id: 'm_1', to_agent: 'claude', age_s: 360, created_at: Math.floor(Date.now() / 1000) },
        { id: 'da_lease_1', kind: 'lease_expired', task_id: 't_1', to_agent: 'claude', created_at: Math.floor(Date.now() / 1000) },
      ],
    });
    const warned = await runOnce('inbox', [], opts);
    assert.deepEqual(warned.cert_warning, { status: 'expiring_soon', expires_at: expAt, hours_left: 2 });
    assert.equal(warned.delivery_alerts.length, 2);
    assert.equal(warned.delivery_alerts[0].kind, 'unacked_slow');
    assert.equal(warned.delivery_alerts[1].kind, 'lease_expired');

    // 3. once task create for non-me agent includes manual-pickup note; for 'me' it does NOT
    const tAgent = await runOnce('task', ['create', 'claude', 'Check auth flow', 'details'], opts);
    assert.equal(tAgent.ok, true);
    assert.equal(tAgent.note, 'Queued for manual pickup — use aim_send to wake the agent immediately');

    const tMe = await runOnce('task', ['create', 'me', 'Buy milk'], opts);
    assert.equal(tMe.ok, true);
    assert.equal(tMe.note, undefined);
  } finally {
    delSecret(ns);
    await relay.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// End-to-end daemon tests (real home/daemon.mjs + fake claude + mock relay)
// =========================================================================

test('Daemon E2E: read_only note/toast, empty_reply exhaustion, timeout 2-attempt cap + retries.json persistence, not_signed_in / me notices, delivery_alerts/cert_warning/rejected, st_* telemetry gating, task note & 30d cloud cert', async () => {
  const relay = await createMockRelay();
  const tag = randomBytes(4).toString('hex');
  const tmp = mkdtempSync(path.join(os.tmpdir(), `aim-daemon-${tag}-`));
  const macDir = path.join(tmp, 'mac');
  const vmDir = path.join(tmp, 'vm');
  const binDir = path.join(tmp, 'bin');
  const modeFile = path.join(tmp, 'mode.txt');
  const invokeFile = path.join(tmp, 'invokes.log');
  const nsMac = `test_mac_${tag}`;
  const nsVm = `test_vm_${tag}`;
  const apiToken = randomBytes(16).toString('hex');
  const port = 48100 + Math.floor(Math.random() * 800);

  mkdirSync(macDir, { recursive: true, mode: 0o700 });
  mkdirSync(vmDir, { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true, mode: 0o755 });

  writeFileSync(
    path.join(binDir, 'claude'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 2.0.0-test"; exit 0; fi
cat >/dev/null
MODE=$(cat "${modeFile}" 2>/dev/null || echo "ok")
echo "$MODE" >> "${invokeFile}"
case "$MODE" in
  ok)
    echo '{"is_error":false,"result":"Reviewed the repo and found the auth bug.","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":10,"output_tokens":10}}'
    exit 0
    ;;
  empty)
    echo '{"is_error":false,"result":"","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":10,"output_tokens":0}}'
    exit 0
    ;;
  timeout)
    echo "exit ? signal SIGTERM (timed out or killed)" >&2
    exit 1
    ;;
  signin)
    echo '{"type":"result","is_error":true,"result":"Not logged in · Please run /login","session_id":"11111111-1111-4111-8111-111111111111"}'
    exit 1
    ;;
esac
`,
    { mode: 0o755 },
  );
  chmodSync(path.join(binDir, 'claude'), 0o755);
  writeFileSync(modeFile, 'ok');
  writeFileSync(path.join(macDir, 'onboarded.json'), JSON.stringify({ at: Date.now() }));

  setSecret(nsMac, {
    handle: relay.handle,
    identity: relay.identity,
    account_token: relay.accountToken,
    api_token: apiToken,
    home: relay.macState,
  });
  setSecret(nsVm, { handle: relay.handle, home: relay.vmState });

  let daemon = null;
  let daemonStderr = '';

  const startDaemon = async () => {
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      AIM_RELAY: relay.url,
      AIM_HOME_DIR: macDir,
      AIM_KEY_NS: nsMac,
      AIM_PORT: String(port),
      AIM_AGENTS: 'claude',
      AIM_NO_UPDATE: '1',
      AIM_NO_MCP_AUTOCONFIG: '1',
      AIM_PROJECTS_IDLE_SYNC: '0',
      AIM_QUIET_HOURS: 'off',
      AIM_AWAY_IDLE_S: '99999999',
      AIM_CANARIES_MS: '99999999',
      AIM_SELFTEST_MS: '99999999',
      AIM_POLL_MS: '150',
      AIM_RETRY_DELAYS_MS: '150,150,150',
    };
    delete env.NODE_TEST_CONTEXT; // Allow track() POSTs to hit our local mock relay /v2/t
    delete env.AIM_NO_TRACK;

    daemon = spawn(process.execPath, [path.resolve('home/daemon.mjs')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    daemon.stderr.on('data', (d) => { daemonStderr += d.toString(); });
    const up = await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { 'x-aim-token': apiToken } });
        return r.status === 200;
      } catch {
        return false;
      }
    }, { timeoutMs: 8000, intervalMs: 100 });
    assert.equal(up, true, `daemon failed to start: ${daemonStderr}`);
  };

  const stopDaemon = async () => {
    if (!daemon) return;
    const p = daemon;
    daemon = null;
    p.kill('SIGTERM');
    await new Promise((res) => p.once('exit', res));
  };

  const macApi = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: { 'x-aim-token': apiToken, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  const vmInbox = () => runOnce('inbox', [], { relay: relay.url, dir: vmDir, ns: nsVm, agent: 'grok' });

  try {
    await startDaemon();

    // -----------------------------------------------------------------
    // 1. Fix #3: read_only substantive own-agent handoff note & toast
    // -----------------------------------------------------------------
    writeFileSync(modeFile, 'ok');
    const roId = relay.enqueueFromVm('claude', { text: 'Handoff: please review and fix the auth bug in server.mjs?' });
    const roReply = await waitFor(async () => {
      const inb = await vmInbox();
      return (inb.replies_to_you || []).find((r) => r.in_reply_to === roId);
    });
    assert.ok(roReply, 'grok should receive reply to substantive handoff');
    assert.match(roReply.text, /\[MIM\] Note: Claude ran in read-only mode \(no file edits or shell commands\)\. Enable agent writes in MIM Settings if you want agents to edit files directly\./);
    assert.ok(roReply.text.length <= 8300);

    const roNotice = await waitFor(async () => {
      const st = (await macApi('/api/status')).body;
      return st.notices.find((n) => n.id === 'ro_' + roId) || null;
    });
    assert.ok(roNotice, 'Mac should receive read-only toast');
    assert.equal(roNotice.title, 'Claude ran read-only');
    assert.deepEqual(roNotice.action, {
      label: 'Allow edits',
      endpoint: '/api/exec-policy',
      payload: { agents: 'full' },
    });

    // -----------------------------------------------------------------
    // 2. Fix #1 + #6: empty_reply attempt 1 retry reply + attempt 2 exhaustion
    // -----------------------------------------------------------------
    writeFileSync(modeFile, 'empty');
    const empId = relay.enqueueFromVm('claude', { text: 'Please summarize the test failures?' });
    const empReplies = [];
    const empDone = await waitFor(async () => {
      const inb = await vmInbox();
      for (const r of inb.replies_to_you || []) {
        if (r.in_reply_to === empId) empReplies.push(r.text);
      }
      const st = (await macApi('/api/status')).body;
      return relay.ackedIds.has(empId) && st.notices.some((n) => n.id === 'fail_' + empId);
    }, { timeoutMs: 6000, intervalMs: 120 });
    assert.equal(empDone, true, 'empty_reply should exhaust, ack, and emit urgent fail notice');
    // Drain any remaining reply
    for (const r of (await vmInbox()).replies_to_you || []) {
      if (r.in_reply_to === empId) empReplies.push(r.text);
    }
    assert.ok(empReplies.some((t) => t.includes('[MIM] Claude returned an empty reply.') && !t.includes('Retrying')), `expected final empty_reply message, got: ${JSON.stringify(empReplies)}`);
    const stEmp = (await macApi('/api/status')).body;
    const empNotice = stEmp.notices.find((n) => n.id === 'fail_' + empId);
    assert.equal(empNotice.title, 'Claude failed');
    assert.match(empNotice.body, /empty reply/i);
    // All tasks created so far should be closed/failed (none left open) and empty_reply task marked failed with fail_reason
    assert.equal(await waitFor(() => [...relay.tasks.values()].filter((t) => t.state === 'open').length === 0 && relay.failedTasks.length >= 1), true, 'empty_reply askTask should be marked failed via /v2/task/fail');
    assert.ok(relay.failedTasks.some((f) => /empty reply/i.test(f.reason || '')), 'empty_reply fail_reason should be sent to /v2/task/fail');
    assert.ok(relay.telemetry.some((e) => e.ev === 'agent_error_empty_reply'), 'organic empty_reply should emit agent_error_empty_reply telemetry');

    // -----------------------------------------------------------------
    // 3. Fix #4 + #1: timeout 1-retry cap (2 attempts total) & retries.json persistence
    // -----------------------------------------------------------------
    writeFileSync(modeFile, 'timeout');
    const invokesBeforeTmo = readFileSync(invokeFile, 'utf8').trim().split('\n').filter(Boolean).length;
    const tmoId = relay.enqueueFromVm('claude', { text: 'Please investigate the flaky build?' });
    const tmoReplies = [];
    const tmoExhausted = await waitFor(async () => {
      const inb = await vmInbox();
      for (const r of inb.replies_to_you || []) {
        if (r.in_reply_to === tmoId) tmoReplies.push(r.text);
      }
      return relay.ackedIds.has(tmoId);
    }, { timeoutMs: 6000, intervalMs: 100 });
    assert.equal(tmoExhausted, true, 'timeout should exhaust and ack after 2 attempts');
    for (const r of (await vmInbox()).replies_to_you || []) {
      if (r.in_reply_to === tmoId) tmoReplies.push(r.text);
    }
    const readEvents = () => readFileSync(path.join(macDir, 'events.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const tmoEvents = readEvents().filter((e) => e.id === tmoId && e.outcome === 'error_held');
    assert.equal(tmoEvents.length, 2, 'timeout must cap at 2 total attempts (1 retry), not 3');
    assert.deepEqual(tmoEvents.map((e) => e.attempt), [1, 2]);
    assert.deepEqual(tmoEvents.map((e) => e.exhausted), [false, true]);
    assert.ok(tmoReplies.some((t) => /\[MIM\].*Retrying \(1\/2\)…/.test(t)), `expected attempt-1 retry reply, got: ${JSON.stringify(tmoReplies)}`);
    assert.ok(tmoReplies.some((t) => /\[MIM\] Claude Code didn't answer in time\./.test(t) && !t.includes('Retrying')), `expected final exhausted reply, got: ${JSON.stringify(tmoReplies)}`);

    // Verify retries.json was persisted with count: 2, exhausted: true
    assert.equal(existsSync(path.join(macDir, 'retries.json')), true);
    const persistedRetries = JSON.parse(readFileSync(path.join(macDir, 'retries.json'), 'utf8'));
    assert.equal(persistedRetries[tmoId]?.count, 2);
    assert.equal(persistedRetries[tmoId]?.exhausted, true);

    const stTmo = (await macApi('/api/status')).body;
    assert.ok(stTmo.notices.some((n) => n.id === 'fail_' + tmoId), 'timeout exhaustion should emit urgent fail notice');
    assert.equal(await waitFor(() => [...relay.tasks.values()].filter((t) => t.state === 'open').length === 0), true, 'timeout askTask should be marked failed on exhaustion');
    assert.ok(relay.failedTasks.some((f) => /didn't answer in time/i.test(f.reason || '')), 'timeout fail_reason should be sent to /v2/task/fail');

    // -----------------------------------------------------------------
    // 4. Fix #4: retries.json persists across restart & prunes >24h entries
    // -----------------------------------------------------------------
    await stopDaemon();
    const restartMsgId = 'm_persist_' + randomBytes(6).toString('hex');
    const staleMsgId = 'm_stale_' + randomBytes(6).toString('hex');
    const nowMs = Date.now();
    writeFileSync(
      path.join(macDir, 'retries.json'),
      JSON.stringify({
        [restartMsgId]: { count: 1, nextAt: nowMs - 1000, exhausted: false, error: "Claude Code didn't answer in time.", code: 'timeout', at: nowMs - 5000 },
        [staleMsgId]: { count: 1, nextAt: nowMs - 1000, exhausted: false, error: 'old', code: 'timeout', at: nowMs - 25 * 3600e3 },
      }),
    );
    const invokesBeforeRestart = readFileSync(invokeFile, 'utf8').trim().split('\n').filter(Boolean).length;
    relay.enqueueFromVm('claude', { text: 'Please verify retry persistence?' }, restartMsgId);
    await startDaemon();

    const restartAcked = await waitFor(() => relay.ackedIds.has(restartMsgId), { timeoutMs: 6000, intervalMs: 100 });
    assert.equal(restartAcked, true, 'restarted message with persisted count=1 should exhaust on its very next attempt');
    const restartEvents = readEvents().filter((e) => e.id === restartMsgId && e.outcome === 'error_held');
    assert.equal(restartEvents.length, 1, 'persisted count=1 should cause exhaustion after only 1 more attempt');
    assert.equal(restartEvents[0].attempt, 2);
    assert.equal(restartEvents[0].exhausted, true);
    const retriesAfterRestart = JSON.parse(readFileSync(path.join(macDir, 'retries.json'), 'utf8'));
    assert.equal(retriesAfterRestart[staleMsgId], undefined, 'entries older than 24h must be pruned on boot');
    assert.equal(retriesAfterRestart[restartMsgId]?.count, 2);

    // -----------------------------------------------------------------
    // 5. Fix #6: st_* self-test errors must NOT emit agent_error_* telemetry or fail_* notices
    // -----------------------------------------------------------------
    const telemetryBeforeSt = relay.telemetry.length;
    writeFileSync(modeFile, 'signin');
    const stMsgId = 'st_' + randomBytes(6).toString('hex');
    relay.enqueueFromVm('claude', { text: 'AIM self-test. Reply with the number 777 only.' }, stMsgId);
    const stAcked = await waitFor(() => relay.ackedIds.has(stMsgId), { timeoutMs: 5000, intervalMs: 100 });
    assert.equal(stAcked, true, 'st_* message should finish & ack');
    await sleep(250);
    const stEvents = relay.telemetry.slice(telemetryBeforeSt).filter((e) => String(e.ev || '').startsWith('agent_error_'));
    assert.equal(stEvents.length, 0, `st_* self-test must NOT emit agent_error_* telemetry, got: ${JSON.stringify(stEvents)}`);
    const stAfterSelfTest = (await macApi('/api/status')).body;
    assert.equal(stAfterSelfTest.notices.some((n) => n.id === 'fail_' + stMsgId), false, 'st_* must not emit fail_* notice');

    // -----------------------------------------------------------------
    // 6. Fix #1: not_signed_in from grok AND from me -> urgent Mac notices & closed askTasks
    // -----------------------------------------------------------------
    const signGrokId = relay.enqueueFromVm('claude', { text: 'Please check the migration status?' });
    const signGrokDone = await waitFor(async () => {
      const st = (await macApi('/api/status')).body;
      return relay.ackedIds.has(signGrokId) && st.notices.some((n) => n.id === 'fail_' + signGrokId);
    }, { timeoutMs: 5000, intervalMs: 100 });
    assert.equal(signGrokDone, true, 'not_signed_in from grok should emit urgent fail notice and ack');
    const signGrokReply = await waitFor(async () => {
      const inb = await vmInbox();
      return (inb.replies_to_you || []).find((r) => r.in_reply_to === signGrokId);
    }, { timeoutMs: 5000, intervalMs: 100 });
    assert.ok(signGrokReply && /isn't signed in/i.test(signGrokReply.text), 'grok should receive [MIM] not_signed_in reply');
    const stSignGrok = (await macApi('/api/status')).body;
    // Also verify setAgent down notice was NOT suppressed for non-retryable not_signed_in
    assert.ok(
      stSignGrok.notices.some((n) => n.id.startsWith('health_claude_')),
      'setAgent down notice must not be suppressed for non-retryable not_signed_in',
    );

    // Now human (`me`) sends to claude while claude is already down/in cooldown
    const meRes = await macApi('/api/send', { from: 'me', to: 'claude', text: 'Please check the build logs?' });
    assert.equal(meRes.status, 200);
    const meMsgId = meRes.body.id;
    const meFailNotice = await waitFor(async () => {
      const st = (await macApi('/api/status')).body;
      return st.notices.find((n) => n.id === 'fail_' + meMsgId);
    }, { timeoutMs: 5000, intervalMs: 100 });
    assert.ok(meFailNotice, 'me -> claude not_signed_in must emit urgent Mac fail notice');
    assert.equal(meFailNotice.title, 'Claude failed');
    assert.equal(await waitFor(() => [...relay.tasks.values()].filter((t) => t.state === 'open').length === 0), true, 'all failed askTasks must leave open state');
    assert.ok(relay.failedTasks.some((f) => /isn't signed in/i.test(f.reason || '')), 'not_signed_in fail_reason should be recorded via /v2/task/fail');

    // -----------------------------------------------------------------
    // 7. Fix #2: rejected unverified sender cert + cert_warning + delivery_alerts (incl. task_unclaimed + plain message + dedupe)
    // -----------------------------------------------------------------
    const expMsgId = relay.enqueueFromExpired('claude', { text: 'Message from expired home cert' });
    const unclaimedMsg = "Claude Code didn't pick up task t_unclaimed_x after 10 minutes.";
    relay.nextInboxExtras.set(relay.macHomeId, {
      cert_warning: { status: 'expiring_soon', expires_at: Math.floor(Date.now() / 1000) + 3600, hours_left: 1 },
      delivery_alerts: [
        { id: 'da_slow_x', kind: 'unacked_slow', msg_id: 'm_slow_x', to_agent: 'grok', age_s: 420, message: "Grok Bot didn't pick up your message after 7 minutes (device may be offline or not polling).", created_at: Math.floor(Date.now() / 1000) },
        { id: 'da_lease_x', kind: 'lease_expired', task_id: 't_lease_x', to_agent: 'grok', created_at: Math.floor(Date.now() / 1000) },
        { id: 'da_exp_x', kind: 'message_expired', msg_id: 'm_exp_x', to_agent: 'grok', created_at: Math.floor(Date.now() / 1000) },
        { id: 'da_unclaimed_x', kind: 'task_unclaimed', task_id: 't_unclaimed_x', to_agent: 'claude', age_s: 600, message: unclaimedMsg, created_at: Math.floor(Date.now() / 1000) },
      ],
    });
    const alertsSeen = await waitFor(async () => {
      const st = (await macApi('/api/status')).body;
      const ids = new Set(st.notices.map((n) => n.id));
      return ids.has('rej_' + expMsgId)
        && [...ids].some((i) => i.startsWith('cert_warn_expiring_soon_'))
        && ids.has('da_da_slow_x')
        && ids.has('da_da_lease_x')
        && ids.has('da_da_exp_x')
        && ids.has('da_da_unclaimed_x');
    }, { timeoutMs: 5000, intervalMs: 100 });
    assert.equal(alertsSeen, true, 'daemon poll() must emit urgent Mac notices for rejected unverified cert, cert_warning, and all delivery_alert kinds incl. task_unclaimed');

    // Wait a couple poll ticks and ensure delivery_alerts are deduped (each appears once) and task_unclaimed prefers plain al.message
    await sleep(450);
    const stDedupe = (await macApi('/api/status')).body;
    const unclaimedNotice = stDedupe.notices.find((n) => n.id === 'da_da_unclaimed_x');
    assert.equal(unclaimedNotice?.title, 'Handoff not picked up');
    assert.equal(unclaimedNotice?.body, unclaimedMsg);
    assert.equal(stDedupe.notices.filter((n) => n.id === 'da_da_slow_x').length, 1, 'delivery_alerts must be deduped by id');
    assert.equal(stDedupe.notices.filter((n) => n.id.startsWith('cert_warn_expiring_soon_')).length, 1, 'cert_warning must be throttled (once per 6h)');

    // -----------------------------------------------------------------
    // 8. Fix #1: [MIM] ... Retrying… status reply must NOT falsely resolve asks or thread status
    // -----------------------------------------------------------------
    const askSend = await macApi('/api/send', { from: 'claude', to: 'grok', text: 'Please check the deploy logs?' });
    assert.equal(askSend.status, 200);
    const askMsgId = askSend.body.id;
    const retryReplyId = relay.enqueueFromVm('claude', {
      in_reply_to: askMsgId,
      text: "[MIM] Grok Bot didn't answer in time. Retrying (1/2)…",
    });
    assert.equal(await waitFor(() => relay.ackedIds.has(retryReplyId), { timeoutMs: 5000, intervalMs: 100 }), true);
    const stMidRetry = (await macApi('/api/status')).body;
    const midAsk = (stMidRetry.asks || []).find((a) => a.id === askMsgId);
    assert.equal(midAsk?.state, 'open', 'Retrying status reply must NOT resolve ask');
    const midThread = (await macApi('/api/threads/all')).body;
    const midMsg = (midThread.messages || []).find((m) => m.id === askMsgId);
    assert.notEqual(midMsg?.status, 'replied', 'Retrying status reply must NOT mark thread replied');

    const finalReplyId = relay.enqueueFromVm('claude', {
      in_reply_to: askMsgId,
      text: 'Deploy logs look clean.',
    });
    assert.equal(await waitFor(() => relay.ackedIds.has(finalReplyId), { timeoutMs: 5000, intervalMs: 100 }), true);
    const stAfterFinal = (await macApi('/api/status')).body;
    const finalAsk = (stAfterFinal.asks || []).find((a) => a.id === askMsgId);
    assert.equal(finalAsk?.state, 'resolved', 'Final reply should resolve the ask');

    // -----------------------------------------------------------------
    // 9. Fix #5 & #2: /api/task/create manual-pickup note + /api/cloud/connect 30d cert
    // -----------------------------------------------------------------
    const taskAgent = await macApi('/api/task/create', { from: 'claude', to_agent: 'grok', title: 'Audit logs', text: 'check errors' });
    assert.equal(taskAgent.status, 200);
    assert.equal(taskAgent.body.note, 'Queued for manual pickup — use aim_send to wake the agent immediately');

    const taskMe = await macApi('/api/task/create', { from: 'claude', to_agent: 'me', title: 'Personal reminder' });
    assert.equal(taskMe.status, 200);
    assert.equal(taskMe.body.note, undefined);

    const cloudRes = await macApi('/api/cloud/connect', { agent: 'duet' });
    assert.equal(cloudRes.status, 200);
    assert.equal(relay.cloudActivated.length, 1);
    const cPayload = relay.cloudActivated[0].cert.payload;
    const ttlSeconds = cPayload.expires_at - (cPayload.not_before + 60);
    assert.equal(ttlSeconds, 30 * 86400, 'newly activated cloud home must receive a 30-day cert');
  } finally {
    await stopDaemon();
    delSecret(nsMac);
    delSecret(nsVm);
    await relay.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
