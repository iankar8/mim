// Regression tests for Phases 1–3:
// 1. Smart doorbell cooldown (batches while unacked, rings immediately once acked).
// 2. Hook-polled VM mode (muse marked on_demand, zero false outages).
// 3. Cross-home task creator ('grok' and 'me' accepted on own account; unknown rejected).
// 4. Friend human-to-human E2E routing (@ian/me <-> @alex/me) with TOFU key pinning.
// 5. Persistent full-text threads store (monotonic receipts, unread counts, retry, seedFromAsks).
// 6. Deferred once-core ack (survives crash before reply, acks on reply).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';
import { createThreads, threadKeyFor } from '../home/threads.mjs';
import { wrap } from '../home/adapters.mjs';
import { ensureMcpConfig, mcpStatus } from '../home/mcp-install.mjs';

async function setupRelay(extra = {}) {
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    ...extra,
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake' },
    bindings: { TEST_SIGNIN: '1', TEST_OPEN_ALL: '1', SIGNUP_PER_HOUR: '1000', WAKE_KEY_SECRET: Buffer.alloc(32, 7).toString('base64') },
  }));
  const db = await mf.getD1Database('DB');
  const schema = await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8');
  for (const st of schema.split(';').map(x => x.trim()).filter(Boolean)) await db.prepare(st).run();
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

  return { mf, db, f, relay, person, pairExtra, api };
}

test('smart doorbell batches while unacked and rings immediately after ack; muse hook mode avoids false outages', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex', 'claude']);
    const grokHome = await e.pairExtra(ian, 'ian', ['grok']);
    const museHome = await e.pairExtra(ian, 'ian', ['muse']);

    // Register doorbell for grok and simulate an initial 2xx ring + unacked message M1.
    const r1 = await e.api('/v2/wake/set', { agent: 'grok', url: 'https://example.invalid/hook', key: 'secret123456' }, ian.token);
    assert.equal(r1.status, 200);

    // Send M1 -> relay inserts message and logs wake attempt (fetch fails in Miniflare sandbox, so seed 200 wake_log at M1 time).
    const s1 = await ian.home.send('me', 'ian', 'grok', { text: 'first ping' });
    const nowS = Math.floor(Date.now() / 1000);
    await e.db.prepare("DELETE FROM wake_log WHERE handle='ian' AND agent='grok'").run();
    await e.db.prepare("INSERT INTO wake_log(handle,agent,reason,status,at) VALUES('ian','grok','message','200',?)").bind(nowS).run();

    // Send M2 while M1 is STILL unacked -> must be batched (not re-rung).
    await ian.home.send('me', 'ian', 'grok', { text: 'second ping while unacked' });
    const logsWhileUnacked = (await e.db.prepare("SELECT status FROM wake_log WHERE handle='ian' AND agent='grok' ORDER BY id").all()).results;
    assert.equal(logsWhileUnacked.at(-1).status, 'batched');

    // Now Grok fetches and acks M1 & M2.
    const got = (await grokHome.inbox()).messages;
    assert.equal(got.length, 2);
    await grokHome.ack(got.map(m => m.id));

    // Send M3 right away (well inside 180s) -> M1 & M2 are acked, so M3 MUST NOT be batched!
    await ian.home.send('me', 'ian', 'grok', { text: 'follow-up after ack' });
    const logsAfterAck = (await e.db.prepare("SELECT status FROM wake_log WHERE handle='ian' AND agent='grok' ORDER BY id").all()).results;
    assert.notEqual(logsAfterAck.at(-1).status, 'batched', 'Follow-up after ack must ring immediately, not batch');

    // Register muse as hook-polled VM -> marked on_demand, zero false outages after 10 min sleep.
    const rHook = await e.api('/v2/wake/set', { agent: 'muse', mode: 'hook' }, ian.token);
    assert.equal(rHook.status, 200);
    const homesRes = await (await e.api('/v2/homes', null, ian.token)).json();
    const museEntry = homesRes.homes.find(h => h.home_id === museHome.st.home_id);
    assert.equal(museEntry.on_demand, true);

    await e.db.prepare('UPDATE homes SET last_seen=? WHERE home_id=?').bind(nowS - 600, museHome.st.home_id).run();
    const sweepRes = await (await e.api('/v2/outages/sweep', {}, ian.token)).json();
    assert.equal(sweepRes.opened_or_closed.length, 0);
  } finally {
    await e.mf.dispose();
  }
});

test('cross-home task creation allows own VM agents and me, while rejecting unknown agents', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex', 'claude']);
    await e.pairExtra(ian, 'ian', ['grok']);

    // Mac home creates a task whose creator_agent is grok (on VM home) or me (owner).
    const okGrok = await ian.home.api('/v2/task/create', { id: 't_aaaaaaaa1111', to_agent: 'codex', creator_agent: 'grok' });
    assert.equal(okGrok.ok, true);
    const okMe = await ian.home.api('/v2/task/create', { id: 't_bbbbbbbb2222', to_agent: 'codex', creator_agent: 'me' });
    assert.equal(okMe.ok, true);

    // Unknown agent not on any of ian's homes is still rejected with 403.
    await assert.rejects(
      ian.home.api('/v2/task/create', { id: 't_cccccccc3333', to_agent: 'codex', creator_agent: 'ghost' }),
      err => err.status === 403
    );
  } finally {
    await e.mf.dispose();
  }
});

test('friend human-to-human E2E messaging (@ian/me <-> @alex/me) works with TOFU pinning and zero agent certs', async () => {
  const e = await setupRelay();
  try {
    const ian = await e.person('ian', ['codex', 'claude']);
    const alex = await e.person('alex', ['codex']);

    await e.api('/v2/friends/request', { handle: 'alex' }, ian.token);
    await e.api('/v2/friends/accept', { handle: 'ian' }, alex.token);

    // Send direct human message @ian/me -> @alex/me even though alex's cert only lists ['codex'].
    const sent = await ian.home.send('me', 'alex', 'me', { text: 'Hey Alex, grabbing coffee at 3?' });
    const alexGot = (await alex.home.inbox()).messages;
    assert.equal(alexGot.length, 1);
    assert.equal(alexGot[0].id, sent.id);
    assert.equal(alexGot[0].from.handle, 'ian');
    assert.equal(alexGot[0].from.agent, 'me');
    assert.equal(alexGot[0].to.agent, 'me');
    assert.equal(alexGot[0].body.text, 'Hey Alex, grabbing coffee at 3?');

    // Receipt back to @ian/me resolves cleanly too.
    await alex.home.send('me', 'ian', 'me', { receipt: 'delivered', for: sent.id });
    const ianGot = (await ian.home.inbox()).messages;
    assert.equal(ianGot.length, 1);
    assert.equal(ianGot[0].body.receipt, 'delivered');
    assert.equal(ianGot[0].body.for, sent.id);
  } finally {
    await e.mf.dispose();
  }
});

test('persistent threads store keeps full text, enforces monotonic statuses, tracks unread, and frames human prompts', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimthr-'));
  try {
    const events = [];
    const store = createThreads({ dir, handle: 'ian', onChange: (k, d) => events.push({ k, d }) });
    const longText = 'Line 1\n' + 'x'.repeat(320) + '\nFinal line.';

    assert.equal(threadKeyFor('@ian/me', '@ian/claude', 'ian'), 'claude');
    assert.equal(threadKeyFor('@alex/me', '@ian/me', 'ian'), '@alex');

    store.append({ id: 'm1', from: '@ian/me', to: '@ian/claude', text: longText, status: 'sending', at: 1000 });
    store.updateStatus('m1', { status: 'sent' });
    store.updateStatus('m1', { status: 'thinking', status_note: 'Thinking…' });
    // Stale 'delivered' must NOT downgrade 'thinking'.
    store.updateStatus('m1', { status: 'delivered' });
    assert.equal(store.getById('m1').status, 'thinking');
    assert.equal(store.getById('m1').text, longText);

    // Incoming reply marks unread until markRead().
    store.append({ id: 'm2', thread: 'claude', from: '@ian/claude', to: '@ian/me', text: 'Full reply here', in_reply_to: 'm1', status: 'replied', at: 2000 });
    store.updateStatus('m1', { status: 'replied', latency_ms: 1000 });

    const beforeRead = store.listThreads({ agents: ['codex', 'claude'], friends: [{ handle: 'alex', state: 'accepted' }] });
    assert.equal(beforeRead.total_unread, 1);
    assert.equal(beforeRead.threads.find(t => t.key === 'claude').unread, 1);
    assert.ok(beforeRead.threads.some(t => t.key === '@alex'));

    store.markRead('claude');
    const afterRead = store.listThreads({ agents: ['codex', 'claude'], friends: [{ handle: 'alex', state: 'accepted' }] });
    assert.equal(afterRead.total_unread, 0);

    // Reload from disk preserves full text & state.
    const reloaded = createThreads({ dir, handle: 'ian' });
    assert.equal(reloaded.getById('m1').text.length, longText.length);
    assert.equal(reloaded.getById('m1').status, 'replied');
    assert.equal(reloaded.getMessages('claude').length, 2);

    // Human prompt framing distinguishes @handle/me from agent-to-agent.
    const framed = wrap({ own: true, from: { handle: 'ian', agent: 'me' }, text: 'ping' });
    assert.match(framed, /^Direct MIM message from @ian \(your owner\)/);
    assert.ok(events.length >= 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP auto-registration installs idempotently for Codex and Claude without clobbering existing config', () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'aimmcp-'));
  try {
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    writeFileSync(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-5"\n');
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'echo' } } }));

    assert.deepEqual(mcpStatus({ homeDir, agents: ['codex', 'claude'] }), { codex: false, claude: false });

    const r1 = ensureMcpConfig({
      homeDir,
      nodePath: '/tmp/node',
      scriptPath: '/tmp/aim2-home.mjs',
      agents: ['codex', 'claude'],
      dataDir: path.join(homeDir, '.aim2'),
    });
    assert.deepEqual(r1, { codex: 'installed', claude: 'installed' });
    assert.deepEqual(mcpStatus({ homeDir, agents: ['codex', 'claude'] }), { codex: true, claude: true });

    // Second run must be idempotent and never duplicate entries.
    const r2 = ensureMcpConfig({ homeDir, nodePath: '/tmp/other', scriptPath: '/tmp/other.mjs', agents: ['codex', 'claude'] });
    assert.deepEqual(r2, { codex: 'already_configured', claude: 'already_configured' });
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('doorbell keys are stored encrypted and still ring with the right bearer; old messages and files are deleted', async () => {
  const rings = [];
  const e = await setupRelay({ outboundService: async (req) => { rings.push({ url: req.url, auth: req.headers.get('authorization') }); return new Response('ok'); } });
  try {
    const ian = await e.person('ian', ['codex']);
    const grokHome = await e.pairExtra(ian, 'ian', ['grok']);
    const plain = 'doorbell-secret-abcdef123';
    assert.equal((await e.api('/v2/wake/set', { agent: 'grok', url: 'https://hooks.example/ring', key: plain }, ian.token)).status, 200);
    const row = await e.db.prepare("SELECT key FROM wakes WHERE handle='ian' AND agent='grok'").first();
    assert.ok(row.key.startsWith('v1:'), 'stored key must be encrypted');
    assert.ok(!row.key.includes(plain), 'plaintext must not be stored');

    await ian.home.send('me', 'ian', 'grok', { text: 'ring me' });
    const ring = rings.find(r => r.url === 'https://hooks.example/ring');
    assert.ok(ring, 'doorbell rang');
    assert.equal(ring.auth, 'Bearer ' + plain, 'relay decrypts the key to ring');

    // Legacy plaintext rows are encrypted by the cron.
    await e.db.prepare("UPDATE wakes SET key='legacy-plain-key' WHERE handle='ian' AND agent='grok'").run();
    const worker = await e.mf.getWorker();
    await worker.scheduled({ cron: '* * * * *' });
    const migrated = await e.db.prepare("SELECT key FROM wakes WHERE handle='ian' AND agent='grok'").first();
    assert.ok(migrated.key.startsWith('v1:') && !migrated.key.includes('legacy-plain-key'));

    // Ack wipes the ciphertext right away.
    const got = (await grokHome.inbox()).messages;
    assert.equal(got.length, 1);
    await grokHome.ack(got.map(m => m.id));
    const acked = await e.db.prepare("SELECT envelope FROM messages WHERE to_agent='grok'").first();
    assert.equal(acked.envelope, '');
    // Rows acked before this change still had ciphertext; the cron wipes them.
    await e.db.prepare("UPDATE messages SET envelope='legacy-cipher' WHERE acked=1").run();
    await worker.scheduled({ cron: '* * * * *' });
    assert.equal((await e.db.prepare("SELECT envelope FROM messages WHERE acked=1").first()).envelope, '');

    // Expired messages, acked messages older than a day, and expired files are deleted by the cron.
    await ian.home.send('me', 'ian', 'grok', { text: 'unread but expired' });
    const t = Math.floor(Date.now() / 1000);
    await e.db.prepare("UPDATE messages SET expires_at=? WHERE acked=0").bind(t - 1).run();
    await e.db.prepare("UPDATE messages SET created_at=? WHERE acked=1").bind(t - 90000).run();
    const r2 = await e.mf.getR2Bucket('BLOBS');
    await r2.put('b_old', 'cipher');
    await e.db.prepare("INSERT INTO blobs VALUES('b_old','ian','ian',6,?,?)").bind(t - 700000, t - 10).run();
    await worker.scheduled({ cron: '* * * * *' });
    assert.equal((await e.db.prepare('SELECT COUNT(*) n FROM messages').first()).n, 0);
    assert.equal((await e.db.prepare("SELECT COUNT(*) n FROM blobs").first()).n, 0);
    assert.equal(await r2.get('b_old'), null);
  } finally { await e.mf.dispose(); }
});
