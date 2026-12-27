// Integration tests for silent-handoff relay & client fixes (Fix #2 & Fix #5):
// 1. GET /v2/homes?include_certs=1 + Home.renewAll() renewing stale (>48h) VM homes with 30d TTL (+ older relay fallback).
// 2. cert_warning ({ status: 'expired' | 'expiring_soon', expires_at, hours_left }) on /v2/inbox, Home.inbox(), cloud aim_inbox & aim_agents.
// 3. cloud.mjs surfacing structured `rejected` entries on expired/missing sender certs + aim_task_create manual-pickup note.
// 4. E2E-safe delivery_alerts (unacked_slow, message_expired, lease_expired persistence + once-only delivery, st_*/cc_* exclusion, 48h acked cleanup).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';

async function setupRelay(extra = {}) {
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    ...extra,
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

  async function provisionCloud(acct, handle, agent, ttl = 30 * 86400) {
    const setup = await (await api('/v2/cloud/create', { agent }, acct.token)).json();
    const cert = A.certify(acct.identity, {
      handle,
      home_id: setup.home_id,
      sign_key: setup.sign_key,
      box_key: setup.box_key,
      agents: [agent],
    }, ttl);
    const act = await (await api('/v2/cloud/activate', { setup_id: setup.setup_id, code: setup.code, cert }, acct.token)).json();
    return { setup, act };
  }

  return { mf, db, f, relay, person, pairExtra, api, provisionCloud };
}

test('GET /v2/homes?include_certs=1 and Home.renewAll() renew stale (>48h) VM homes with 30d TTL and fall back on older relays', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex', 'claude']);
    const grokHome = await e.pairExtra(ian, 'ian', ['grok']);
    const dormantMac = await e.pairExtra(ian, 'ian', ['opencode']);
    const revokedHome = await e.pairExtra(ian, 'ian', ['muse']);

    // Mark grok as on_demand via wake hook; revoke muse.
    assert.equal((await e.api('/v2/wake/set', { agent: 'grok', mode: 'hook' }, ian.token)).status, 200);
    assert.equal((await e.api('/v2/home/revoke', { home_id: revokedHome.st.home_id }, ian.token)).status, 200);

    // Expire grok and dormantMac certs AND set last_seen > 48h ago (5 days ago).
    const t = Math.floor(Date.now() / 1000);
    const expiredGrokCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: grokHome.st.home_id,
      sign_key: grokHome.st.device.sign_pub,
      box_key: grokHome.st.device.box_pub,
      agents: ['grok'],
    }, 86400, t - 5 * 86400);
    const expiredDormantCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: dormantMac.st.home_id,
      sign_key: dormantMac.st.device.sign_pub,
      box_key: dormantMac.st.device.box_pub,
      agents: ['opencode'],
    }, 86400, t - 5 * 86400);

    await e.db.prepare('UPDATE homes SET cert=?, last_seen=? WHERE home_id=?')
      .bind(JSON.stringify(expiredGrokCert), t - 5 * 86400, grokHome.st.home_id).run();
    await e.db.prepare('UPDATE homes SET cert=?, last_seen=? WHERE home_id=?')
      .bind(JSON.stringify(expiredDormantCert), t - 5 * 86400, dormantMac.st.home_id).run();

    // Without include_certs=1, /v2/homes omits cert; with include_certs=1, returns all non-revoked homes + certs.
    const plainHomes = await (await e.api('/v2/homes', null, ian.token)).json();
    assert.equal(plainHomes.homes.length, 3);
    assert.equal(plainHomes.homes.every((h) => h.cert === undefined), true);

    const withCerts = await (await e.api('/v2/homes?include_certs=1', null, ian.token)).json();
    assert.equal(withCerts.homes.length, 3);
    assert.equal(withCerts.homes.some((h) => h.home_id === revokedHome.st.home_id), false);
    const grokEntry = withCerts.homes.find((h) => h.home_id === grokHome.st.home_id);
    assert.equal(grokEntry.on_demand, true);
    assert.equal(grokEntry.cert.payload.home_id, grokHome.st.home_id);

    // Before renewAll, sending to grok fails because cert is expired.
    await assert.rejects(ian.home.send('me', 'ian', 'grok', { text: 'before renew' }), /No verified home/);

    // renewAll renews Mac (24h), stale on-demand Grok (30d), and stale dormantMac (24h).
    const renewed = await Home.renewAll({
      relay: e.relay,
      accountToken: ian.token,
      identity: ian.identity,
      handle: 'ian',
      fetchImpl: e.f,
    });
    assert.ok(renewed.includes(ian.home.st.home_id));
    assert.ok(renewed.includes(grokHome.st.home_id));
    assert.ok(renewed.includes(dormantMac.st.home_id));
    assert.equal(renewed.includes(revokedHome.st.home_id), false);

    // Verify TTLs in D1: grok got >= 30d TTL, always-on Mac got ~24h TTL.
    const grokRow = await e.db.prepare('SELECT cert FROM homes WHERE home_id=?').bind(grokHome.st.home_id).first();
    const macRow = await e.db.prepare('SELECT cert FROM homes WHERE home_id=?').bind(ian.home.st.home_id).first();
    const grokTtl = JSON.parse(grokRow.cert).payload.expires_at - Math.floor(Date.now() / 1000);
    const macTtl = JSON.parse(macRow.cert).payload.expires_at - Math.floor(Date.now() / 1000);
    assert.ok(grokTtl > 29 * 86400 && grokTtl <= 30 * 86400 + 10, `expected ~30d TTL for on-demand VM, got ${grokTtl}s`);
    assert.ok(macTtl > 86000 && macTtl <= 86410, `expected ~24h TTL for always-on Mac, got ${macTtl}s`);

    // Sending to grok works immediately after renewAll!
    await ian.home.send('me', 'ian', 'grok', { text: 'after renewAll' });
    const grokInbox = await grokHome.inbox();
    assert.equal(grokInbox.messages.length, 1);
    assert.equal(grokInbox.messages[0].body.text, 'after renewAll');

    // Older-relay fallback: if /v2/homes ignores ?include_certs=1 (returns homes without `cert`), renewAll falls back to /v2/identity/:handle.
    let identityCalled = false;
    const legacyFetch = async (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/v2/homes') {
        return e.f(e.relay + '/v2/homes', opts); // strip ?include_certs=1 like an older relay
      }
      if (u.pathname.startsWith('/v2/identity/')) identityCalled = true;
      return e.f(url, opts);
    };
    const renewedLegacy = await Home.renewAll({
      relay: e.relay,
      accountToken: ian.token,
      identity: ian.identity,
      handle: 'ian',
      fetchImpl: legacyFetch,
    });
    assert.equal(identityCalled, true, 'must fall back to /v2/identity/:handle when /v2/homes omits cert');
    assert.ok(renewedLegacy.includes(grokHome.st.home_id));
    // And preserved 30d TTL on grok!
    const grokRow2 = await e.db.prepare('SELECT cert FROM homes WHERE home_id=?').bind(grokHome.st.home_id).first();
    const grokTtl2 = JSON.parse(grokRow2.cert).payload.expires_at - Math.floor(Date.now() / 1000);
    assert.ok(grokTtl2 > 29 * 86400, `expected >=29d TTL preserved on fallback, got ${grokTtl2}s`);
  } finally {
    await e.mf.dispose();
  }
});

test('cert_warning reports null (>6h), expiring_soon (<6h), and expired on GET /v2/inbox, Home.inbox(), cloud aim_inbox, and aim_agents', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex']);
    const { setup, act } = await e.provisionCloud(ian, 'ian', 'duet', 30 * 86400);
    const restPath = new URL(act.rest_url).pathname;

    // 1. Healthy cert (>6h left) -> cert_warning: null everywhere.
    const okBox = await ian.home.inbox();
    assert.equal(okBox.cert_warning, null);
    assert.deepEqual(okBox.delivery_alerts, []);
    const okCloudInbox = await (await e.f(e.relay + restPath + '/inbox')).json();
    assert.equal(okCloudInbox.cert_warning, null);
    const okCloudAgents = await (await e.f(e.relay + restPath + '/agents')).json();
    assert.equal(okCloudAgents.cert_warning, null);

    // 2. Expiring soon (<6h left, e.g. 2.5h = 9000s) -> status: 'expiring_soon'.
    const t = Math.floor(Date.now() / 1000);
    const soonMacCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: ian.home.st.home_id,
      sign_key: ian.home.st.device.sign_pub,
      box_key: ian.home.st.device.box_pub,
      agents: ['codex'],
    }, 9000, t);
    const soonDuetCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: act.home_id,
      sign_key: setup.sign_key,
      box_key: setup.box_key,
      agents: ['duet'],
    }, 7200, t);
    await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(soonMacCert), ian.home.st.home_id).run();
    await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(soonDuetCert), act.home_id).run();

    const soonBox = await ian.home.inbox();
    assert.equal(soonBox.cert_warning?.status, 'expiring_soon');
    assert.equal(soonBox.cert_warning?.expires_at, soonMacCert.payload.expires_at);
    assert.ok(soonBox.cert_warning.hours_left > 2 && soonBox.cert_warning.hours_left <= 2.55);

    const soonCloudInbox = await (await e.f(e.relay + restPath + '/inbox')).json();
    assert.equal(soonCloudInbox.cert_warning?.status, 'expiring_soon');
    assert.equal(soonCloudInbox.cert_warning?.expires_at, soonDuetCert.payload.expires_at);
    assert.ok(soonCloudInbox.cert_warning.hours_left > 1.5 && soonCloudInbox.cert_warning.hours_left <= 2.05);

    const soonCloudAgents = await (await e.f(e.relay + restPath + '/agents')).json();
    assert.equal(soonCloudAgents.cert_warning?.status, 'expiring_soon');
    assert.equal(soonCloudAgents.cert_warning?.expires_at, soonDuetCert.payload.expires_at);

    // 3. Expired cert -> status: 'expired', hours_left: 0.
    const expMacCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: ian.home.st.home_id,
      sign_key: ian.home.st.device.sign_pub,
      box_key: ian.home.st.device.box_pub,
      agents: ['codex'],
    }, 86400, t - 90000);
    const expDuetCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: act.home_id,
      sign_key: setup.sign_key,
      box_key: setup.box_key,
      agents: ['duet'],
    }, 86400, t - 90000);
    await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(expMacCert), ian.home.st.home_id).run();
    await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(expDuetCert), act.home_id).run();

    const expBox = await ian.home.inbox();
    assert.deepEqual(expBox.cert_warning, {
      status: 'expired',
      expires_at: expMacCert.payload.expires_at,
      hours_left: 0,
    });

    const expCloudInbox = await (await e.f(e.relay + restPath + '/inbox')).json();
    assert.deepEqual(expCloudInbox.cert_warning, {
      status: 'expired',
      expires_at: expDuetCert.payload.expires_at,
      hours_left: 0,
    });

    const expCloudAgents = await (await e.f(e.relay + restPath + '/agents')).json();
    assert.deepEqual(expCloudAgents.cert_warning, {
      status: 'expired',
      expires_at: expDuetCert.payload.expires_at,
      hours_left: 0,
    });
  } finally {
    await e.mf.dispose();
  }
});

test('cloud.mjs surfaces structured rejected sender-expired messages and aim_task_create manual-pickup note', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex']);
    const { act } = await e.provisionCloud(ian, 'ian', 'duet', 30 * 86400);
    const restPath = new URL(act.rest_url).pathname;

    // Mac sends a sealed message to duet, then Mac's cert expires before duet polls.
    const sent = await ian.home.send('codex', 'ian', 'duet', { text: 'Please check PR #42' });
    const t = Math.floor(Date.now() / 1000);
    const expiredMacCert = A.certify(ian.identity, {
      handle: 'ian',
      home_id: ian.home.st.home_id,
      sign_key: ian.home.st.device.sign_pub,
      box_key: ian.home.st.device.box_pub,
      agents: ['codex'],
    }, 86400, t - 90000);
    await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?')
      .bind(JSON.stringify(expiredMacCert), ian.home.st.home_id).run();

    // Also inject a message from a nonexistent sender handle to verify !senderId path.
    await e.db.prepare(
      'INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,0)'
    ).bind('m_ghost1:' + act.home_id, 'nobody_here', 'h_ghost', 'ian', 'duet', act.home_id, '{}', t, t + 3600).run();

    const cloudBox = await (await e.f(e.relay + restPath + '/inbox')).json();
    assert.equal(cloudBox.waiting.length, 0);
    assert.equal(cloudBox.rejected.length, 2);
    const macRej = cloudBox.rejected.find((r) => r.id === sent.id);
    assert.deepEqual(macRej, {
      id: sent.id,
      from_handle: 'ian',
      from_home: ian.home.st.home_id,
      reason: 'sender_home_missing_or_expired',
    });
    const ghostRej = cloudBox.rejected.find((r) => r.id === 'm_ghost1');
    assert.deepEqual(ghostRej, {
      id: 'm_ghost1',
      from_handle: 'nobody_here',
      from_home: 'h_ghost',
      reason: 'sender_identity_missing',
    });

    // Both rejected messages were acked so a second poll does not repeat them.
    const cloudBox2 = await (await e.f(e.relay + restPath + '/inbox')).json();
    assert.deepEqual(cloudBox2.rejected, []);

    // Restore valid Mac cert so aim_task_create can deliver to codex.
    await ian.home.renew(ian.identity);

    // aim_task_create for non-'me' agent returns manual-pickup note.
    const rAgentTask = await (await e.f(e.relay + restPath + '/task', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to_agent: 'codex', title: 'Audit auth middleware' }),
    })).json();
    assert.equal(rAgentTask.ok, true);
    assert.equal(rAgentTask.to_agent, 'codex');
    assert.equal(rAgentTask.note, 'Queued for manual pickup — use aim_send to wake the agent immediately');

    // aim_task_create for 'me' personal to-do does NOT attach the manual-pickup note.
    const rMeTask = await (await e.f(e.relay + restPath + '/task', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to_agent: 'me', title: 'Buy coffee beans' }),
    })).json();
    assert.equal(rMeTask.ok, true);
    assert.equal(rMeTask.to_agent, 'me');
    assert.equal(rMeTask.note, undefined);
  } finally {
    await e.mf.dispose();
  }
});

test('delivery_alerts: unacked_slow, message_expired, lease_expired persistence, once-only delivery, st_*/cc_* exclusion, and 48h acked cleanup', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex', 'claude']);
    const grokHome = await e.pairExtra(ian, 'ian', ['grok']);
    const { act: duetAct } = await e.provisionCloud(ian, 'ian', 'duet', 30 * 86400);
    const duetRest = new URL(duetAct.rest_url).pathname;
    const worker = await e.mf.getWorker();
    const t = Math.floor(Date.now() / 1000);

    // --- 1) unacked_slow (>300s) + skip st_* and cc_* + skip multi-home already-acked fanout ---
    const slowMsg = await ian.home.send('codex', 'ian', 'grok', { text: 'Slow handoff' }, 'm_slow001');
    // Self-test message & cc message should be skipped.
    await ian.home.send('codex', 'ian', 'grok', { text: 'AIM self-test ping' }, 'st_probe001');
    await ian.home.send('me', 'ian', 'me', { _cc: { id: 'm_ccorig', to: 'grok', text: 'cc copy' } }, 'cc_m_ccorig');
    // Multi-home fanout to 'me': Mac acks its copy while grok never acks -> must NOT trigger false unacked_slow!
    const fanoutMsg = await ian.home.send('codex', 'ian', 'me', { text: 'Broadcast to me' }, 'm_fanout001');
    const macGotFanout = await ian.home.inbox();
    assert.ok(macGotFanout.messages.some((m) => m.id === fanoutMsg.id));
    await ian.home.ack(macGotFanout.messages.map((m) => m.id));

    // Backdate created_at by 400s on all unacked rows so they qualify for >300s sweep.
    await e.db.prepare('UPDATE messages SET created_at=? WHERE acked=0').bind(t - 400).run();

    // Run sweep via POST /v2/outages/sweep.
    const sw1 = await (await e.api('/v2/outages/sweep', {}, ian.token)).json();
    assert.ok(Array.isArray(sw1.opened_or_closed));

    // Sender (Mac) gets ONLY m_slow001 unacked_slow alert.
    const macBox1 = await ian.home.inbox();
    assert.equal(macBox1.delivery_alerts.length, 1);
    assert.equal(macBox1.delivery_alerts[0].id, 'da_slow_' + slowMsg.id);
    assert.equal(macBox1.delivery_alerts[0].kind, 'unacked_slow');
    assert.equal(macBox1.delivery_alerts[0].msg_id, slowMsg.id);
    assert.equal(macBox1.delivery_alerts[0].to_agent, 'grok');
    assert.ok(macBox1.delivery_alerts[0].age_s >= 395);

    // Re-running sweep and polling again yields NO duplicate (idempotent + once-only).
    await e.api('/v2/outages/sweep', {}, ian.token);
    const macBox2 = await ian.home.inbox();
    assert.deepEqual(macBox2.delivery_alerts, []);

    // --- 2) message_expired in cleanup() (skip st_* and cc_*) ---
    const expMsg = await ian.home.send('codex', 'ian', 'grok', { text: 'Will expire' }, 'm_exp001');
    await ian.home.send('codex', 'ian', 'grok', { text: 'AIM self-test expiring' }, 'st_exp001');
    await e.db.prepare("UPDATE messages SET expires_at=?, created_at=? WHERE id LIKE 'm_exp001:%' OR id LIKE 'st_exp001:%' OR id LIKE 'cc_%'")
      .bind(t - 5, t - 86500).run();

    await worker.scheduled({ cron: '* * * * *' });

    // Expired rows are deleted from messages.
    const leftExp = await e.db.prepare("SELECT COUNT(*) n FROM messages WHERE id LIKE 'm_exp001:%' OR id LIKE 'st_exp001:%'").first();
    assert.equal(leftExp.n, 0);

    // Sender (Mac) gets ONLY m_exp001 message_expired alert (no forged message rows!).
    const macBox3 = await ian.home.inbox();
    assert.equal(macBox3.messages.length, 0, 'relay must never forge E2E messages for alerts');
    assert.equal(macBox3.delivery_alerts.length, 1);
    assert.equal(macBox3.delivery_alerts[0].kind, 'message_expired');
    assert.equal(macBox3.delivery_alerts[0].msg_id, expMsg.id);
    assert.equal(macBox3.delivery_alerts[0].to_agent, 'grok');
    assert.deepEqual((await ian.home.inbox()).delivery_alerts, []);

    // --- 3) lease_expired persistence + creator-home & handle-wide & cloud delivery_alerts ---
    // Task A: created by grok -> assigned to codex (Mac claims, lease expires -> grokHome alerted).
    await grokHome.api('/v2/task/create', { id: 't_leasegrok01', to_agent: 'codex', creator_agent: 'grok' });
    await ian.home.api('/v2/task/claim', { id: 't_leasegrok01', agent: 'codex', lease_s: 1 });
    // Task B: created by duet (cloud) -> assigned to codex (Mac claims, lease expires -> duet cloud alerted).
    await ian.home.api('/v2/task/create', { id: 't_leaseduet01', to_agent: 'codex', creator_agent: 'duet' });
    await ian.home.api('/v2/task/claim', { id: 't_leaseduet01', agent: 'codex', lease_s: 1 });
    // Task C: created by me -> assigned to codex (Mac claims, lease expires -> handle-wide to_home IS NULL alert).
    await ian.home.api('/v2/task/create', { id: 't_leaseme0001', to_agent: 'codex', creator_agent: 'me' });
    await ian.home.api('/v2/task/claim', { id: 't_leaseme0001', agent: 'codex', lease_s: 1 });

    // Backdate lease_until to past so sweep expires them immediately.
    await e.db.prepare("UPDATE tasks SET lease_until=? WHERE state='claimed'").bind(t - 15).run();

    await e.api('/v2/outages/sweep', {}, ian.token);

    // Verify all 3 tasks are persisted back to state='open', claimed_by=NULL, lease_until=0 in D1.
    for (const tid of ['t_leasegrok01', 't_leaseduet01', 't_leaseme0001']) {
      const row = await e.db.prepare('SELECT state, claimed_by, lease_until FROM tasks WHERE id=?').bind(tid).first();
      assert.deepEqual(row, { state: 'open', claimed_by: null, lease_until: 0 }, `task ${tid} must persist back to open`);
    }

    // Grok receives t_leasegrok01 (and only once).
    // Clear any leftover messages for grok first; check delivery_alerts specifically.
    const grokBox1 = await grokHome.inbox();
    const grokLeaseAlert = grokBox1.delivery_alerts.find((a) => a.task_id === 't_leasegrok01');
    assert.ok(grokLeaseAlert, 'grok must receive lease_expired alert for task it created');
    assert.equal(grokLeaseAlert.kind, 'lease_expired');
    assert.equal(grokLeaseAlert.to_agent, 'codex');
    // Second poll: once-only.
    assert.deepEqual((await grokHome.inbox()).delivery_alerts, []);

    // Duet cloud home receives t_leaseduet01 via REST /inbox (once-only).
    const duetBox1 = await (await e.f(e.relay + duetRest + '/inbox')).json();
    const duetLeaseAlert = duetBox1.delivery_alerts.find((a) => a.task_id === 't_leaseduet01');
    assert.ok(duetLeaseAlert, 'cloud home duet must receive lease_expired alert via fetchInbox');
    assert.equal(duetLeaseAlert.kind, 'lease_expired');
    assert.equal(duetLeaseAlert.to_agent, 'codex');
    const duetBox2 = await (await e.f(e.relay + duetRest + '/inbox')).json();
    assert.deepEqual(duetBox2.delivery_alerts, []);

    // Note: t_leaseme0001 had to_home=NULL so the first home on 'ian' that polled (grokBox1 above) picked it up & acked it!
    // Verify it was delivered to a home on 'ian' and marked acked=1.
    const meAlertRow = await e.db.prepare("SELECT acked, to_home FROM delivery_alerts WHERE task_id='t_leaseme0001'").first();
    assert.equal(meAlertRow.to_home, null);
    assert.equal(meAlertRow.acked, 1);

    // --- 4) Acked alerts older than 48h are purged by cleanup(), while recent acked alerts stay ---
    // Clear m_slow001 first (in real life a 24h-TTL message is long expired/acked before its alert turns 48h old).
    await e.db.prepare("UPDATE messages SET acked=1 WHERE id LIKE 'm_slow001:%'").run();
    await e.db.prepare("UPDATE delivery_alerts SET created_at=? WHERE id=?").bind(t - 180000, 'da_slow_' + slowMsg.id).run();
    await worker.scheduled({ cron: '* * * * *' });
    const oldGone = await e.db.prepare('SELECT 1 FROM delivery_alerts WHERE id=?').bind('da_slow_' + slowMsg.id).first();
    const recentKept = await e.db.prepare('SELECT 1 FROM delivery_alerts WHERE id=?').bind('da_exp_' + expMsg.id).first();
    assert.equal(oldGone, null, 'acked delivery_alert older than 48h must be cleaned up');
    assert.ok(recentKept, 'recent acked delivery_alert (<48h) must be retained');
  } finally {
    await e.mf.dispose();
  }
});

test('an authenticated inbox read can select one other sender from a bounded complete live snapshot', async () => {
  const e = await setupRelay();
  try {
    const alice = await e.person('alice', ['grok']), carol = await e.person('carol', ['claude']);
    const home = alice.home.st, other = carol.home.st, t = Math.floor(Date.now() / 1000);
    const read = async token => e.api('/v2/inbox', {other_sender: true, to_home: home.home_id}, token);
    const inspect = async () => (await read(home.home_token)).json();
    const db = e.db;
    const row = (id, sender, exp, acked = 0) => {
      const envelope = A.seal(sender.device, {handle: sender.handle, home: sender.home_id, agent: sender.agents[0]},
        {handle: 'alice', agent: 'grok'}, home.device.box_pub, {text: id});
      return db.prepare('INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .bind(id + ':' + home.home_id, sender.handle, sender.home_id, 'alice', 'grok', home.home_id, JSON.stringify(envelope), t, exp, acked);
    };
    // All 200 rows share a timestamp. The regular inbox decides the first page.
    const pending = Array.from({length: 198}, (_, i) => row('a' + i, home, t + 600));
    pending.push(row('older', other, t + 600), row('newer', other, t + 600),
      row('gone', other, t - 1), row('complete', other, t + 600, 1));
    for (let i = 0; i < pending.length; i += 16) await db.batch(pending.slice(i, i + 16));
    const primary = await (await e.api('/v2/inbox', null, home.home_token)).json();
    assert.equal(primary.messages.length, 100);
    assert.equal(primary.can_read_other, true);
    assert.equal(primary.can_read_batch, true);
    assert.equal((await read(null)).status, 401);
    assert.equal((await read(alice.token)).status, 401);
    assert.deepEqual(await (await read(other.home_token)).json(), {});
    await db.prepare('UPDATE homes SET last_seen=1 WHERE home_id=?').bind(home.home_id).run();
    await db.prepare("INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at,acked) VALUES('waiting','alice',?,'unacked_slow',?,0)")
      .bind(home.home_id, t).run();
    const snapshot = await inspect();
    assert.equal(snapshot.other.id, 'older');
    assert.equal(snapshot.held.length, 199);
    assert.deepEqual(snapshot.held.slice(0, 100), primary.messages.map(m => m.id));
    assert.equal(snapshot.held.at(-1), 'newer');
    assert.equal((await db.prepare("SELECT acked FROM delivery_alerts WHERE id='waiting'").first()).acked, 0);
    assert.equal((await db.prepare('SELECT last_seen FROM homes WHERE home_id=?').bind(home.home_id).first()).last_seen, 1);
    const calls = [];
    const reader = new Home({relay: e.relay, state: home, fetchImpl: async (url, opts) => {
      calls.push(opts.method + ' ' + new URL(url).pathname);
      // Simulate a relay advertising only the original single-row read.
      if (url.endsWith('/inbox') && opts.method === 'GET') {
        const page = await (await e.f(url, opts)).json();
        assert.equal(page.can_read_batch, true);
        delete page.can_read_batch;
        return Response.json(page);
      }
      if (url.endsWith('/inbox') && opts.method === 'POST') assert.deepEqual(JSON.parse(opts.body), {other_sender: true});
      return url.endsWith('/identity/alice') ? Response.json({}, {status: 503}) : e.f(url, opts);
    }});
    assert.deepEqual((await reader.inbox()).delivery_alerts.map(a => a.id), ['waiting']);
    assert.deepEqual(calls.splice(0), ['GET /v2/inbox', 'GET /v2/identity/alice']);
    const result = await reader.inbox();
    assert.deepEqual(calls, ['GET /v2/inbox', 'GET /v2/identity/alice', 'POST /v2/inbox', 'GET /v2/identity/carol']);
    assert.deepEqual(result.deferred, snapshot.held);
    assert.deepEqual(result.messages.map(m => m.body.text), ['older']);
    assert.deepEqual(result.delivery_alerts, []);
    const current = new Home({relay: e.relay, state: home, fetchImpl: async (url, opts) =>
      url.endsWith('/identity/alice') ? Response.json({}, {status: 503}) : e.f(url, opts)});
    const batch = await current.inbox();
    assert.deepEqual(batch.messages.map(m => m.body.text), ['older', 'newer']);
    assert.deepEqual(batch.deferred, snapshot.held.slice(0, -1));
    assert.deepEqual(batch.rejected, []);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM messages WHERE acked=1').first()).n, 1);
    await row('too-many', other, t + 600).run();
    assert.deepEqual(await inspect(), {});
    assert.deepEqual((await current.inbox()).messages, []);
    await reader.ack(['older']);
    assert.equal((await inspect()).other.id, 'newer');
    await db.prepare('UPDATE messages SET created_at=? WHERE id=?').bind(t - 1, 'newer:' + home.home_id).run();
    assert.deepEqual(await inspect(), {}); // Mixed first page never needs the extra read.
    assert.equal((await (await e.api('/v2/inbox', null, home.home_token)).json()).can_read_other, undefined);
  } finally {
    await e.mf.dispose();
  }
});

test('a batch is home-only, ordered across blocked rows and bounded by sender, count and encrypted bytes', async () => {
  const e = await setupRelay();
  try {
    const alice = await e.person('alice', ['grok']), bob = await e.person('bob', ['claude']);
    const healthy = await e.person('carol', ['claude']), next = await e.person('david', ['claude']);
    const home = alice.home.st, t = Math.floor(Date.now() / 1000), db = e.db;
    const read = (token, batch = true) => e.api('/v2/inbox', {other_sender: true, batch, to_home: home.home_id}, token);
    const inspect = async () => (await read(home.home_token)).json();
    const seal = (sender, text) => JSON.stringify(A.seal(sender.device,
      {handle: sender.handle, home: sender.home_id, agent: sender.agents[0]},
      {handle: 'alice', agent: 'grok'}, home.device.box_pub, {text}));
    const row = (person, id, exp = t + 3600, ack = 0) => {
      const from = person.home.st;
      return db.prepare('INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .bind(id + ':' + home.home_id, from.handle, from.home_id, 'alice', 'grok', home.home_id, seal(from, id), t, exp, ack);
    };
    const front = Array.from({length: 100}, (_, i) => row(i % 2 ? bob : alice, 'p' + i));
    const tail = Array.from({length: 21}, (_, i) => row(healthy, 'c' + i));
    tail.splice(2, 0, row(bob, 'interleaved'));
    const rows = [...front, row(healthy, 'expired', t - 1), row(healthy, 'acked', t + 3600, 1), ...tail];
    for (let i = 0; i < rows.length; i += 12) await db.batch(rows.slice(i, i + 12));
    assert.equal((await read(null)).status, 401);
    assert.equal((await read(alice.token)).status, 401);
    assert.deepEqual(await (await read(bob.home.st.home_token)).json(), {});
    assert.deepEqual(await (await read(home.home_token, false)).json(), {});
    const primary = await (await e.api('/v2/inbox', null, home.home_token)).json();
    assert.equal(primary.can_read_batch, true);
    assert.equal(primary.can_read_other, undefined);
    const ids = primary.messages.map(m => m.id), burst = Array.from({length: 21}, (_, i) => 'c' + i);
    const snapshot = await inspect();
    assert.deepEqual(snapshot.ids, [...ids, ...burst.toSpliced(2, 0, 'interleaved')]);
    assert.deepEqual(snapshot.others.map(m => m.id), burst.slice(0, 20));
    const reader = new Home({relay: e.relay, state: home, fetchImpl: async (url, opts) =>
      /identity\/(alice|bob)$/.test(url) ? Response.json({}, {status: 503}) : e.f(url, opts)});
    const opened = await reader.inbox();
    assert.deepEqual(opened.messages.map(m => m.body.text), burst.slice(0, 20));
    assert.deepEqual(opened.deferred, [...ids, 'interleaved', 'c20']);
    const change = (id, sender, text) => db.prepare('UPDATE messages SET from_handle=?,from_home=?,envelope=? WHERE id=?')
      .bind(sender.handle, sender.home_id, seal(sender, text), id + ':' + home.home_id).run();
    await change('c3', next.home.st, 'later sender');
    assert.deepEqual((await inspect()).others.map(m => m.id), burst.slice(0, 3));
    const large = 'x'.repeat(50000);
    await change('c1', healthy.home.st, large);
    assert.deepEqual((await inspect()).others.map(m => m.id), ['c0']);
    await reader.ack(['c0']);
    assert.deepEqual((await reader.inbox()).messages.map(m => m.body.text), [large]);
    await change('c1', healthy.home.st, 'c1');
    await change('c3', healthy.home.st, 'c3');
    await row(healthy, 'c21').run();
    const twenty = await reader.inbox();
    assert.deepEqual(twenty.messages.map(m => m.id), burst.slice(1));
    await reader.ack(twenty.messages.map(m => m.id));
    const one = await reader.inbox();
    assert.deepEqual(one.messages.map(m => m.id), ['c21']);
    assert.deepEqual(one.deferred, [...ids, 'interleaved']);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM messages WHERE acked=0 AND envelope<>''").first()).n, 103);
    // A bad later row must not suppress an older verified receipt. Keep the
    // bad row and everything behind it sealed, including an empty external ID.
    await row(healthy, 'c22').run();
    await row(healthy, 'c23').run();
    const sender = healthy.home.st, valid = seal(sender, 'c22');
    let stored = 'c22:' + home.home_id;
    for (const [envelope, from = sender.home_id, agent = 'grok', id = 'c22'] of [
      ['{}'], ['{"ct":""}'], ['null'], ['{'], [valid, ''], [valid, sender.home_id, ''],
      [valid, sender.home_id, 'grok', '']
    ]) {
      const key = id + ':' + home.home_id;
      await db.prepare('UPDATE messages SET id=?,envelope=?,from_home=?,to_agent=? WHERE id=?')
        .bind(key, envelope, from, agent, stored).run();
      stored = key;
      const box = await reader.inbox();
      assert.deepEqual(box.messages.map(m => m.body.text), ['c21']);
      assert.deepEqual(box.rejected, []);
      assert.deepEqual(box.deferred, [...ids, 'interleaved', id, 'c23']);
    }
    await reader.ack(['c21']);
    assert.deepEqual(await inspect(), {});
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM messages WHERE acked=0 AND envelope<>''").first()).n, 104);
    await db.prepare('UPDATE messages SET id=? WHERE id=?').bind('c22:' + home.home_id, stored).run();
    assert.deepEqual((await reader.inbox()).messages.map(m => m.body.text), ['c22', 'c23']);
    await change('p0', next.home.st, 'third blocked sender');
    assert.deepEqual(await inspect(), {});
    assert.equal((await (await e.api('/v2/inbox', null, home.home_token)).json()).can_read_batch, undefined);
  } finally { await e.mf.dispose(); }
});
