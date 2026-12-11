// Regression test reproducing Jonathan's "receiver never claims" handoff trace:
// 1. Grok Bot (VM with webhook) creates task for Claude Code -> Claude never claims -> CLAIM_TIMEOUT_S sweep fires.
// 2. Proves task_unclaimed delivery_alert carries plain human-readable `message`, delivered to BOTH Grok Bot and Mac (deduped).
// 3. Proves Grok Bot's webhook sink is rung with event='delivery_alert' (bypassing message batch cooldown, never duplicated on re-sweep).
// 4. Proves plain `message` on unacked_slow / message_expired / lease_expired + webhook wake on sender alerts.
// 5. Proves POST /v2/task/fail persists state='failed' + fail_reason, visible in /v2/task/list and cloud aim_tasks, excluded from aim_context.tasks_open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';

async function setupRelay({ bindings = {}, outboundService } = {}) {
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    ...(outboundService ? { outboundService } : {}),
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake', CHAN_HUB: 'ChanHub' },
    bindings: {
      TEST_SIGNIN: '1',
      TEST_OPEN_ALL: '1',
      SIGNUP_PER_HOUR: '1000',
      WAKE_KEY_SECRET: Buffer.alloc(32, 7).toString('base64'),
      ...bindings,
    },
  }));
  const db = await mf.getD1Database('DB');
  const schema = await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8');
  for (const st of schema.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(st).run();
  const f = (u, o) => mf.dispatchFetch(u, o);
  const relay = 'http://relay';
  await A.ready;

  async function person(handle, agents) {
    const identity = A.newIdentity();
    const signup = await (await f(relay + '/v2/signup', {
      method: 'POST',
      body: JSON.stringify({ handle, identity_key: identity.pub }),
    })).json();
    const home = new Home({ relay, fetchImpl: f });
    const code = await home.requestPairing(handle, agents);
    await Home.approve({ relay, accountToken: signup.account_token, identity, handle, code, fetchImpl: f });
    await home.claim();
    return { identity, token: signup.account_token, home };
  }

  async function pairExtra(acct, handle, agents) {
    const home = new Home({ relay, fetchImpl: f });
    const code = await home.requestPairing(handle, agents);
    await Home.approve({ relay, accountToken: acct.token, identity: acct.identity, handle, code, fetchImpl: f });
    await home.claim();
    return home;
  }

  const api = (p, body, tok) => f(relay + p, {
    method: body ? 'POST' : 'GET',
    headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });

  async function provisionCloud(acct, handle, agent) {
    const setup = await (await api('/v2/cloud/create', { agent }, acct.token)).json();
    const cert = A.certify(acct.identity, {
      handle,
      home_id: setup.home_id,
      sign_key: setup.sign_key,
      box_key: setup.box_key,
      agents: [agent],
    }, 30 * 86400);
    const act = await (await api('/v2/cloud/activate', { setup_id: setup.setup_id, code: setup.code, cert }, acct.token)).json();
    return { setup, act };
  }

  return { mf, db, f, relay, person, pairExtra, api, provisionCloud };
}

test('Jonathan unclaimed handoff repro: task_unclaimed alerts both Grok Bot and Mac, rings Grok webhook once, and skips personal to-dos', async () => {
  const sinkHits = [];
  const e = await setupRelay({
    bindings: { CLAIM_TIMEOUT_S: '1' },
    outboundService: async (req) => {
      const body = await req.json().catch(() => ({}));
      sinkHits.push({ url: req.url, auth: req.headers.get('authorization'), body });
      return new Response('ok', { status: 200 });
    },
  });
  try {
    const jon = await e.person('jonathan', ['claude', 'codex']);
    const grokHome = await e.pairExtra(jon, 'jonathan', ['grok']);

    // Register Grok Bot's webhook doorbell.
    const wRes = await e.api('/v2/wake/set', { agent: 'grok', url: 'https://grok.example/hook', key: 'grok-secret-999' }, jon.token);
    assert.equal(wRes.status, 200);

    // Seed a recent 2xx wake_log entry (<180s ago) to prove delivery_alert bypasses the message batch cooldown.
    const t = Math.floor(Date.now() / 1000);
    await e.db.prepare("INSERT INTO wake_log(handle,agent,reason,status,at) VALUES('jonathan','grok','message','200',?)").bind(t - 10).run();

    // Grok Bot creates a handoff task for Claude Code (never claimed) + a personal to-do for 'me' (must NOT alert).
    await grokHome.api('/v2/task/create', { id: 't_jonhandoff01', to_agent: 'claude', creator_agent: 'grok' });
    await grokHome.api('/v2/task/create', { id: 't_jontodo00001', to_agent: 'me', creator_agent: 'grok' });
    // Also create a Mac-originated unclaimed task to confirm Mac is deduplicated (1 alert, not 2).
    await jon.home.api('/v2/task/create', { id: 't_macorigin001', to_agent: 'grok', creator_agent: 'codex' });

    // Backdate tasks by 10 minutes (600s > CLAIM_TIMEOUT_S=1).
    await e.db.prepare('UPDATE tasks SET created_at=?').bind(t - 600).run();

    // Trigger relay sweep.
    const sw = await e.api('/v2/outages/sweep', {}, jon.token);
    assert.equal(sw.status, 200);

    // 1) Grok Bot's webhook sink WAS rung with event='delivery_alert' and plain instructions!
    const alertHits = sinkHits.filter((h) => h.url === 'https://grok.example/hook' && h.body?.event === 'delivery_alert');
    assert.equal(alertHits.length, 1, 'Grok Bot webhook must be rung for delivery_alert');
    assert.equal(alertHits[0].auth, 'Bearer grok-secret-999');
    assert.equal(
      alertHits[0].body.text,
      'MIM handoff alert for @jonathan/grok: a handoff failed or stalled. Run once inbox to read delivery_alerts and notify @jonathan in this chat with the plain reason.'
    );
    const wakeLog = (await e.db.prepare("SELECT reason, status FROM wake_log WHERE handle='jonathan' AND agent='grok' AND reason='delivery_alert'").all()).results;
    assert.equal(wakeLog.length, 1);
    assert.equal(wakeLog[0].status, '200');

    // 2) Grok Bot's inbox receives task_unclaimed for t_jonhandoff01 with plain message (NOT the personal to-do!).
    const grokBox = await grokHome.inbox();
    assert.equal(grokBox.delivery_alerts.length, 1);
    assert.equal(grokBox.delivery_alerts[0].kind, 'task_unclaimed');
    assert.equal(grokBox.delivery_alerts[0].task_id, 't_jonhandoff01');
    assert.equal(grokBox.delivery_alerts[0].to_agent, 'claude');
    assert.match(grokBox.delivery_alerts[0].message, /^Claude Code didn't pick up task t_jonhandoff01 after \d+ minutes\.$/);

    // 3) Mac home ALSO receives task_unclaimed for t_jonhandoff01 AND exactly ONE copy for t_macorigin001 (deduped).
    const macBox = await jon.home.inbox();
    const jonAlertOnMac = macBox.delivery_alerts.filter((a) => a.task_id === 't_jonhandoff01');
    const macOriginOnMac = macBox.delivery_alerts.filter((a) => a.task_id === 't_macorigin001');
    const todoAlertOnMac = macBox.delivery_alerts.filter((a) => a.task_id === 't_jontodo00001');
    assert.equal(jonAlertOnMac.length, 1, 'Mac must receive plain alert for Grok->Claude unclaimed task');
    assert.equal(jonAlertOnMac[0].kind, 'task_unclaimed');
    assert.match(jonAlertOnMac[0].message, /^Claude Code didn't pick up task t_jonhandoff01 after \d+ minutes\.$/);
    assert.equal(macOriginOnMac.length, 1, 'Mac must receive exactly one deduplicated copy when creator is also on Mac');
    assert.match(macOriginOnMac[0].message, /^Grok Bot didn't pick up task t_macorigin001 after \d+ minutes\.$/);
    assert.equal(todoAlertOnMac.length, 0, 'Personal to-dos (to_agent=me) must never trigger task_unclaimed');

    // 4) Re-running sweep does NOT duplicate alerts or re-ring Grok's webhook.
    await e.api('/v2/outages/sweep', {}, jon.token);
    assert.deepEqual((await grokHome.inbox()).delivery_alerts, []);
    assert.deepEqual((await jon.home.inbox()).delivery_alerts, []);
    const alertHitsAfter = sinkHits.filter((h) => h.url === 'https://grok.example/hook' && h.body?.event === 'delivery_alert');
    assert.equal(alertHitsAfter.length, 1, 'Re-sweep must not re-ring webhook for already-inserted alert');
  } finally {
    await e.mf.dispose();
  }
});

test('plain human-readable message on unacked_slow, message_expired, lease_expired + webhook wake for Grok-originated alerts', async () => {
  const sinkHits = [];
  const e = await setupRelay({
    outboundService: async (req) => {
      const body = await req.json().catch(() => ({}));
      sinkHits.push({ url: req.url, body });
      return new Response('ok', { status: 200 });
    },
  });
  try {
    const jon = await e.person('jonathan', ['claude']);
    const grokHome = await e.pairExtra(jon, 'jonathan', ['grok']);
    await e.api('/v2/wake/set', { agent: 'grok', url: 'https://grok.example/hook', key: 'k12345678' }, jon.token);
    const worker = await e.mf.getWorker();
    const t = Math.floor(Date.now() / 1000);

    // Grok sends message to Claude -> goes unacked > 300s -> sweep alerts Grok + rings Grok webhook.
    await grokHome.send('grok', 'jonathan', 'claude', { text: 'Please inspect logs' }, 'm_slowgrok01');
    await e.db.prepare("UPDATE messages SET created_at=? WHERE id LIKE 'm_slowgrok01:%'").bind(t - 420).run();

    // Grok creates task -> Claude claims -> lease expires.
    await grokHome.api('/v2/task/create', { id: 't_leaseplain01', to_agent: 'claude', creator_agent: 'grok' });
    await jon.home.api('/v2/task/claim', { id: 't_leaseplain01', agent: 'claude', lease_s: 1 });
    await e.db.prepare("UPDATE tasks SET lease_until=? WHERE id='t_leaseplain01'").bind(t - 5).run();

    await e.api('/v2/outages/sweep', {}, jon.token);
    const grokBox1 = await grokHome.inbox();
    const slowAl = grokBox1.delivery_alerts.find((a) => a.kind === 'unacked_slow');
    const leaseAl = grokBox1.delivery_alerts.find((a) => a.kind === 'lease_expired');
    assert.ok(slowAl);
    assert.match(slowAl.message, /^Claude Code didn't pick up your message after \d+ minutes \(device may be offline or not polling\)\.$/);
    assert.ok(leaseAl);
    assert.equal(leaseAl.message, "Claude Code claimed task t_leaseplain01 but didn't finish it before the lease expired.");
    assert.equal(
      sinkHits.filter((h) => h.body?.event === 'delivery_alert').length,
      1,
      'Multiple alerts in one sweep coalesce into a single webhook ring for Grok'
    );

    // Expire a second Grok -> Claude message in cleanup() -> message_expired plain message + webhook ring.
    await grokHome.send('grok', 'jonathan', 'claude', { text: 'Will expire' }, 'm_expgrok01');
    await e.db.prepare("UPDATE messages SET expires_at=?, created_at=? WHERE id LIKE 'm_expgrok01:%'").bind(t - 10, t - 86500).run();
    await worker.scheduled({ cron: '* * * * *' });

    const grokBox2 = await grokHome.inbox();
    const expAl = grokBox2.delivery_alerts.find((a) => a.kind === 'message_expired');
    assert.ok(expAl);
    assert.equal(expAl.message, 'Claude Code never received your message before it expired after 24 hours.');
    assert.equal(
      sinkHits.filter((h) => h.body?.event === 'delivery_alert').length,
      2,
      'cleanup() message_expired alert must also ring Grok webhook'
    );
  } finally {
    await e.mf.dispose();
  }
});

test('POST /v2/task/fail persists state=failed + fail_reason, visible in /v2/task/list and cloud aim_tasks, excluded from aim_context.tasks_open', async () => {
  const e = await setupRelay();
  try {
    const jon = await e.person('jonathan', ['claude', 'codex']);
    const { act: duetAct } = await e.provisionCloud(jon, 'jonathan', 'duet');
    const duetRest = new URL(duetAct.rest_url).pathname;

    await jon.home.api('/v2/task/create', { id: 't_failcase001', to_agent: 'claude', creator_agent: 'me' });
    await jon.home.api('/v2/task/create', { id: 't_opencase001', to_agent: 'codex', creator_agent: 'me' });

    const longReason = 'Claude Code is not signed in — ' + 'x'.repeat(300);
    const failRes = await jon.home.api('/v2/task/fail', { id: 't_failcase001', reason: longReason });
    assert.equal(failRes.ok, true);

    // Raw D1 row has state='failed' (NOT 'done'), truncated fail_reason (<=240), and non-null done_at.
    const raw = await e.db.prepare("SELECT state, fail_reason, done_at FROM tasks WHERE id='t_failcase001'").first();
    assert.equal(raw.state, 'failed');
    assert.equal(raw.fail_reason.length, 240);
    assert.ok(raw.fail_reason.startsWith('Claude Code is not signed in — '));
    assert.ok(raw.done_at > 0);

    // /v2/task/list returns state='failed' and fail_reason.
    const listRes = await jon.home.api('/v2/task/list');
    const failedEntry = listRes.tasks.find((tk) => tk.id === 't_failcase001');
    assert.equal(failedEntry.state, 'failed');
    assert.equal(failedEntry.fail_reason, raw.fail_reason);

    // Cloud aim_tasks returns state='failed' and fail_reason.
    const cloudTasks = await (await e.f(e.relay + duetRest + '/tasks')).json();
    const cloudFailed = cloudTasks.tasks.find((tk) => tk.id === 't_failcase001');
    assert.equal(cloudFailed.state, 'failed');
    assert.equal(cloudFailed.fail_reason, raw.fail_reason);

    // Cloud aim_context filters failed tasks out of tasks_open (only t_opencase001 remains).
    const cloudCtx = await (await e.f(e.relay + duetRest + '/context')).json();
    assert.equal(cloudCtx.tasks_open.some((tk) => tk.id === 't_failcase001'), false);
    assert.equal(cloudCtx.tasks_open.some((tk) => tk.id === 't_opencase001'), true);

    // Reopening a failed task clears fail_reason back to null.
    await jon.home.api('/v2/task/reopen', { id: 't_failcase001' });
    const reopened = await e.db.prepare("SELECT state, fail_reason, done_at FROM tasks WHERE id='t_failcase001'").first();
    assert.deepEqual(reopened, { state: 'open', fail_reason: null, done_at: null });
  } finally {
    await e.mf.dispose();
  }
});
