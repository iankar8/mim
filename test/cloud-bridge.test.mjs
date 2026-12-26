import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../client/aim.mjs';
import * as C from '../relay/crypto.mjs';
import { createCloudBridge } from '../relay/cloud.mjs';

// Minimal in-memory SQLite-backed D1 shim using node:sqlite (built into Node 22)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function makeD1() {
  const sq = new DatabaseSync(':memory:');
  const schema = readFileSync(path.resolve('relay/schema.sql'), 'utf8');
  for (const stmt of schema.split(';').map((s) => s.trim()).filter(Boolean)) {
    try { sq.exec(stmt); } catch {}
  }
  const wrapStmt = (sql, binds = []) => ({
    bind: (...args) => wrapStmt(sql, args),
    first: async () => {
      const row = sq.prepare(sql).get(...binds);
      return row ?? null;
    },
    all: async () => ({ results: sq.prepare(sql).all(...binds) }),
    run: async () => {
      const info = sq.prepare(sql).run(...binds);
      return { meta: { changes: info.changes } };
    },
    _exec: () => sq.prepare(sql).run(...binds),
  });
  return {
    sq,
    prepare: (sql) => wrapStmt(sql),
    batch: async (stmts) => stmts.map((s) => s._exec()),
  };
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

test('pure-JS relay/crypto.mjs is 100% wire-compatible with libsodium client/aim.mjs', async () => {
  await A.ready;
  const id = A.newIdentity();
  const macDev = A.newDevice();
  const cloudDev = C.newDevice();

  // Cert created by Mac (libsodium) verifies in Worker (pure JS)
  const cloudCert = A.certify(id, {
    handle: 'ian',
    home_id: 'h_cloud1',
    sign_key: cloudDev.sign_pub,
    box_key: cloudDev.box_pub,
    agents: ['duet'],
  });
  assert.equal(C.checkCert(id.pub, 'ian', cloudCert), true);
  assert.equal(C.checkCert(id.pub, 'other', cloudCert), false);

  // Mac seals -> Cloud opens
  const envMacToCloud = A.seal(
    macDev,
    { handle: 'ian', agent: 'codex', home: 'h_mac1' },
    { handle: 'ian', agent: 'duet' },
    cloudDev.box_pub,
    { text: 'Hello Duet from libsodium!' }
  );
  const openedByCloud = C.open(cloudDev, envMacToCloud, macDev.sign_pub);
  assert.equal(openedByCloud.body.text, 'Hello Duet from libsodium!');
  assert.equal(openedByCloud.from.agent, 'codex');

  // Cloud seals -> Mac opens
  const envCloudToMac = C.seal(
    cloudDev,
    { handle: 'ian', agent: 'duet', home: 'h_cloud1' },
    { handle: 'ian', agent: 'codex' },
    macDev.box_pub,
    { text: 'Hello Codex from pure-JS Worker!' }
  );
  const openedByMac = A.open(macDev, envCloudToMac, cloudDev.sign_pub);
  assert.equal(openedByMac.body.text, 'Hello Codex from pure-JS Worker!');
  assert.equal(openedByMac.from.agent, 'duet');

  // Wrong sender key is rejected in both directions
  assert.throws(() => C.open(cloudDev, envMacToCloud, cloudDev.sign_pub));
  assert.throws(() => A.open(macDev, envCloudToMac, macDev.sign_pub));
});

test('Cloud Home Bridge: provision, MCP (Duet), REST (Instinct), safety guardrails, and revoke', async (suite) => {
  await A.ready;
  const db = makeD1();
  const pings = [];
  const wakes = [];
  const env = {
    DB: db,
    WAKE_KEY_SECRET: b64(crypto.getRandomValues(new Uint8Array(32))),
    WAKE: {
      idFromName: (name) => name,
      get: (id) => ({ fetch: async () => { pings.push(id); return new Response('ok'); } }),
    },
  };

  // Seed account + Mac home in D1
  const id = A.newIdentity();
  const macDev = A.newDevice();
  const t = Math.floor(Date.now() / 1000);
  const macCert = A.certify(id, {
    handle: 'ian',
    home_id: 'h_mac1',
    sign_key: macDev.sign_pub,
    box_key: macDev.box_pub,
    agents: ['codex', 'claude'],
  });
  await db.prepare('INSERT INTO accounts VALUES(?,?,?,?)').bind('ian', await shaHex('acct_tok'), id.pub, t).run();
  await db.prepare('INSERT INTO homes(home_id,handle,cert,token_hash,revoked,created_at,last_seen) VALUES(?,?,?,?,0,?,?)')
    .bind('h_mac1', 'ian', JSON.stringify(macCert), await shaHex('mac_tok'), t, t).run();

  const bridge = createCloudBridge({
    env,
    db,
    sha: shaHex,
    now: () => Math.floor(Date.now() / 1000),
    sealWakeKey: sealKey,
    openWakeKey: openKey,
    wakeAgent: async (_env, handle, agent, reason) => { wakes.push({ handle, agent, reason }); return 200; },
    fail: (s, m) => { const e = new Error(m); e.status = s; throw e; },
    AGENT: /^[a-z0-9_]{2,20}$/,
  });

  const call = async (method, urlPath, body = null, who = {}) => {
    const req = new Request(`https://relay.example${urlPath}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return bridge.handleRequest(req, new URL(req.url), who);
  };

  // 1) Provision Claude Duet Cloud Home
  const rCreate = await call('POST', '/v2/cloud/create', { agent: 'duet' }, { handle: 'ian', owner: true });
  assert.equal(rCreate.status, 200);
  const setup = await rCreate.json();
  assert.equal(setup.agent, 'duet');
  assert.ok(setup.home_id.startsWith('h_'));

  const duetCert = A.certify(id, {
    handle: 'ian',
    home_id: setup.home_id,
    sign_key: setup.sign_key,
    box_key: setup.box_key,
    agents: ['duet'],
  });
  const rAct = await call('POST', '/v2/cloud/activate', { setup_id: setup.setup_id, code: setup.code, cert: duetCert }, { handle: 'ian', owner: true });
  assert.equal(rAct.status, 200);
  const act = await rAct.json();
  assert.equal(act.ok, true);
  assert.ok(act.mcp_url.startsWith('https://relay.example/mcp/'));
  assert.ok(act.rest_url.startsWith('https://relay.example/a/'));

  // Device key in D1 must be encrypted (v1:...), never plaintext JSON
  const chRow = await db.prepare('SELECT device_enc, home_token_enc FROM cloud_homes WHERE home_id=?').bind(act.home_id).first();
  assert.ok(chRow.device_enc.startsWith('v1:'));
  assert.ok(chRow.home_token_enc.startsWith('v1:'));

  // Wake registered as hook://local so Duet is treated as on-demand
  const wakeRow = await db.prepare('SELECT url FROM wakes WHERE handle=? AND agent=?').bind('ian', 'duet').first();
  assert.equal(wakeRow.url, 'hook://local');

  // 2) MCP Streamable HTTP: initialize + notification 202 + tools/list + aim_agents
  const mcpPath = new URL(act.mcp_url).pathname;
  const rInit = await call('POST', mcpPath, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(rInit.status, 200);
  assert.ok(rInit.headers.get('mcp-session-id'));
  const initJson = await rInit.json();
  assert.equal(initJson.result.serverInfo.name, 'aim-duet');

  const rNotif = await call('POST', mcpPath, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(rNotif.status, 202);

  const rTools = await call('POST', mcpPath, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const toolsJson = await rTools.json();
  assert.ok(toolsJson.result.tools.some((x) => x.name === 'aim_send'));
  assert.ok(toolsJson.result.tools.some((x) => x.name === 'aim_wait'));

  // 3) MCP aim_send -> Mac opens sealed envelope with libsodium
  const rSend = await call('POST', mcpPath, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'aim_send', arguments: { to: '@ian/codex', text: 'Ping from Cloud Duet!' } },
  });
  const sendOut = JSON.parse((await rSend.json()).result.content[0].text);
  assert.equal(sendOut.ok, true);
  assert.ok(pings.includes('h_mac1'));

  const macMsg = await db.prepare('SELECT * FROM messages WHERE to_home=? AND acked=0').bind('h_mac1').first();
  assert.ok(macMsg);
  const openedOnMac = A.open(macDev, JSON.parse(macMsg.envelope), setup.sign_key);
  assert.equal(openedOnMac.from.agent, 'duet');
  assert.equal(openedOnMac.body.text, 'Ping from Cloud Duet!');

  // 4) Safety guardrail: external account send MUST be refused
  const rExt = await call('POST', mcpPath, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'aim_send', arguments: { to: '@stranger/codex', text: 'Hi outsider' } },
  });
  const extRes = await rExt.json();
  assert.equal(extRes.result.isError, true);
  assert.match(extRes.result.content[0].text, /owner approval/i);

  // 5) Mac sends message to @ian/duet -> MCP aim_inbox fetches (defers ack) -> aim_reply sends & acks
  const macToDuetEnv = A.seal(
    macDev,
    { handle: 'ian', agent: 'codex', home: 'h_mac1' },
    { handle: 'ian', agent: 'duet' },
    setup.box_key,
    { text: 'Can you summarize my calendar?' }
  );
  await db.prepare(
    'INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,0)'
  ).bind('m_in1:' + act.home_id, 'ian', 'h_mac1', 'ian', 'duet', act.home_id, JSON.stringify(macToDuetEnv), t, t + 3600).run();

  const rInbox = await call('POST', mcpPath, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'aim_inbox', arguments: {} } });
  const inboxOut = JSON.parse((await rInbox.json()).result.content[0].text);
  assert.equal(inboxOut.waiting.length, 1);
  assert.equal(inboxOut.waiting[0].id, 'm_in1');
  assert.match(inboxOut.waiting[0].text, /summarize my calendar/);

  // Deferred ack: still acked=0 until aim_reply
  const beforeReply = await db.prepare('SELECT acked FROM messages WHERE id=?').bind('m_in1:' + act.home_id).first();
  assert.equal(beforeReply.acked, 0);

  const rReply = await call('POST', mcpPath, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'aim_reply', arguments: { id: 'm_in1', text: 'Two meetings at 2pm and 4pm.' } },
  });
  const replyOut = JSON.parse((await rReply.json()).result.content[0].text);
  assert.equal(replyOut.ok, true);

  const afterReply = await db.prepare('SELECT acked FROM messages WHERE id=?').bind('m_in1:' + act.home_id).first();
  assert.equal(afterReply.acked, 1);

  // 6) REST endpoint (/a/<secret>/*) works cleanly for Instinct + tasks
  const restPath = new URL(act.rest_url).pathname;
  await suite.test('cloud inbox commits acknowledgements as one batch after saving state', async (test) => {
    db.sq.exec('SAVEPOINT fixture');
    test.after(() => db.sq.exec('ROLLBACK TO fixture; RELEASE fixture'));
    const batch = db.batch;
    const sizes = [];
    // Model D1's transaction for this test, including rollback on a real SQL error.
    test.mock.method(db, 'batch', async (statements) => {
      sizes.push(statements.length);
      db.sq.exec('SAVEPOINT ack_batch');
      try {
        const result = await batch(statements);
        db.sq.exec('RELEASE ack_batch');
        return result;
      } catch (error) {
        db.sq.exec('ROLLBACK TO ack_batch; RELEASE ack_batch');
        throw error;
      }
    });
    const insert = db.sq.prepare(`INSERT INTO messages
      (id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at)
      VALUES(?,'ian','h_mac1','ian','duet',?,?,?,?)`);
    const add = (i, body, home = act.home_id) => {
      const envelope = body && A.seal(macDev, { handle: 'ian', agent: 'codex', home: 'h_mac1' },
        { handle: 'ian', agent: 'duet' }, setup.box_key, body);
      insert.run(`m_page${i}:${home}`, home, JSON.stringify(envelope), t + i, t + 3600);
    };
    const inbox = async () => (await call('GET', `${restPath}/inbox`)).json();
    const rows = () => db.sq.prepare("SELECT id,acked,envelope FROM messages WHERE id GLOB 'm_page*' ORDER BY created_at,id").all();
    const tasks = Array.from({ length: 100 }, (_, i) => ({ id: 't_' + String(i).padStart(8, '0'), title: 'Task ' + i }));
    tasks.forEach((task, i) => add(i, { task }));
    add(0, { text: 'other home' }, 'h_mac1');
    add(100, { text: 'next page', in_reply_to: 'm_first' });
    const original = rows();
    db.sq.exec(`CREATE TEMP TRIGGER interrupt_acks BEFORE UPDATE OF acked ON messages
      WHEN OLD.id GLOB 'm_page50:*' BEGIN SELECT RAISE(ABORT, 'interrupted ACK 51'); END`);
    await assert.rejects(inbox(), /interrupted ACK 51/);
    assert.equal(rows().filter(r => r.acked).length, 0, 'a failed batch must leave no partial acknowledgements');
    assert.deepEqual(rows(), original, 'all envelopes must survive a failed batch');
    const state = JSON.parse(db.sq.prepare('SELECT state_json FROM cloud_homes').get().state_json);
    assert.equal(state.task_titles[tasks[99].id], tasks[99].title, 'state saved before acknowledgements');
    db.sq.exec('DROP TRIGGER interrupt_acks');

    assert.deepEqual((await inbox()).new_tasks.map(task => task.id), tasks.map(task => task.id));
    const after = rows();
    assert.equal(after.filter(r => r.acked && r.envelope === '').length, 100);
    assert.deepEqual(after.filter(r => !r.acked), original.filter(r => r.id.endsWith(':h_mac1') || r.id.startsWith('m_page100:')));
    assert.deepEqual((await inbox()).replies_to_you.map(r => r.id), ['m_page100']);
    assert.deepEqual((await inbox()).replies_to_you, []);
    assert.deepEqual(sizes, [100, 100], 'singleton and empty pages do not batch');

    add(101, { text: 'keep open' });
    add(102, { text: 'done', in_reply_to: 'm_first' });
    add(103, null);
    const mixed = await inbox();
    assert.deepEqual(mixed.waiting.map(m => m.id), ['m_page101']);
    assert.deepEqual(mixed.replies_to_you.map(m => m.id), ['m_page102']);
    assert.deepEqual(mixed.rejected.map(m => m.id), ['m_page103']);
    assert.deepEqual((await inbox()).waiting.map(m => m.id), ['m_page101']);
    assert.deepEqual(sizes, [100, 100, 2]);
  });

  await suite.test('idle wait preserves a concurrent task title and keeps both timestamps current', async (test) => {
    const state = JSON.parse(db.sq.prepare('SELECT state_json FROM cloud_homes').get().state_json);
    for (let i = 0; i < 200; i++) state.task_titles['t_' + String(i).padStart(16, '0')] = 'x'.repeat(200);
    db.sq.prepare('UPDATE cloud_homes SET state_json=?').run(JSON.stringify(state));
    db.sq.exec(`
      CREATE TEMP TABLE saves (json TEXT);
      CREATE TEMP TRIGGER track_state AFTER UPDATE OF state_json ON cloud_homes
      BEGIN INSERT INTO saves VALUES (NEW.state_json); END;
    `);
    test.after(() => db.sq.exec('DROP TRIGGER track_state; DROP TABLE saves;'));
    let clock = t * 1000;
    const pause = Promise.withResolvers();
    let sleeps = 0;
    test.mock.method(Date, 'now', () => clock);
    test.mock.method(globalThis, 'setTimeout', (resume, ms) => {
      clock += ms;
      if (++sleeps === 1) pause.resolve(resume);
      else queueMicrotask(resume);
    });
    const waiting = call('GET', `${restPath}/wait?timeout_s=45`);
    const resume = await Promise.race([pause.promise, waiting]);
    assert.equal(typeof resume, 'function');
    const task = await (await call('POST', `${restPath}/task`, { to_agent: 'codex', title: 'New title' })).json();
    assert.equal(task.ok, true);
    resume();
    const box = await (await waiting).json();
    assert.equal(box.ready, false);
    assert.equal(sleeps, 30);
    const stored = db.sq.prepare('SELECT state_json, last_used, last_seen FROM cloud_homes JOIN homes USING(home_id)').get();
    const titles = JSON.parse(stored.state_json).task_titles;
    assert.equal(titles[task.id], task.title);
    assert.equal(Object.keys(titles).length, 200);
    assert.equal(stored.last_used, t + 45);
    assert.equal(stored.last_seen, t + 45);
    assert.equal(db.sq.prepare('SELECT COUNT(*) AS n FROM saves').get().n, 1, 'only the new task writes state');
  });

  await suite.test('task arriving mid-wait must persist before acknowledgement, even after a failed save', async (test) => {
    const task = { id: 't_1234abcd', title: 'Incoming' };
    const envelope = A.seal(macDev, { handle: 'ian', agent: 'codex', home: 'h_mac1' },
      { handle: 'ian', agent: 'duet' }, setup.box_key, { task });
    const msg = 'm_task:' + act.home_id;
    test.mock.method(globalThis, 'setTimeout', (resume) => {
      db.sq.prepare('INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,0)')
        .run(msg, 'ian', 'h_mac1', 'ian', 'duet', act.home_id, JSON.stringify(envelope), t, t + 3600);
      db.sq.exec(`CREATE TEMP TRIGGER drop_save BEFORE UPDATE OF state_json ON cloud_homes
        BEGIN SELECT RAISE(FAIL, 'D1 write interrupted'); END;`);
      queueMicrotask(resume);
    });
    await assert.rejects(call('GET', `${restPath}/wait?timeout_s=2`), /D1 write interrupted/);
    const ack = () => db.sq.prepare('SELECT acked FROM messages WHERE id=?').get(msg).acked;
    assert.equal(ack(), 0);
    db.sq.exec('DROP TRIGGER drop_save');
    const retried = await (await call('GET', `${restPath}/wait?timeout_s=2`)).json();
    assert.equal(retried.ready, true);
    assert.equal(retried.new_tasks[0].id, task.id);
    assert.equal(JSON.parse(db.sq.prepare('SELECT state_json FROM cloud_homes').get().state_json).task_titles[task.id], task.title);
    assert.equal(ack(), 1);
  });

  await suite.test('an empty inbox retries a failed state save in the same MCP batch', async (test) => {
    db.sq.exec(`
      CREATE TEMP TABLE failures (n INTEGER);
      CREATE TEMP TRIGGER interrupt_once BEFORE UPDATE OF state_json ON cloud_homes
      WHEN instr(NEW.state_json, 'Retry in batch') AND NOT EXISTS (SELECT 1 FROM failures)
      BEGIN
        INSERT INTO failures VALUES (1);
        SELECT RAISE(FAIL, 'D1 write interrupted');
      END;
    `);
    test.after(() => db.sq.exec('DROP TRIGGER interrupt_once; DROP TABLE failures;'));
    const tool = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const res = await call('POST', mcpPath, [
      tool(1, 'aim_inbox'),
      tool(2, 'aim_task_create', { to_agent: 'codex', title: 'Retry in batch' }),
      tool(3, 'aim_inbox'),
    ]);
    const replies = await res.json();
    assert.deepEqual(replies.map(r => r.result.isError), [false, true, false]);
    assert.match(replies[1].result.content[0].text, /D1 write interrupted/);
    const tasks = await (await call('GET', `${restPath}/tasks`)).json();
    assert.ok(tasks.tasks.some(task => task.title === 'Retry in batch'));
  });

  const rAgents = await call('GET', `${restPath}/agents`);
  assert.equal(rAgents.status, 200);
  const agentsJson = await rAgents.json();
  assert.ok(agentsJson.agents.some((a) => a.agent === 'codex'));
  assert.ok(agentsJson.agents.some((a) => a.agent === 'duet'));

  const rTask = await call('POST', `${restPath}/task`, { to_agent: 'me', title: 'Buy coffee beans' });
  const taskJson = await rTask.json();
  assert.equal(taskJson.ok, true);
  assert.equal(taskJson.to_agent, 'me');

  const rTasks = await call('GET', `${restPath}/tasks`);
  const tasksJson = await rTasks.json();
  assert.ok(tasksJson.tasks.some((tk) => tk.id === taskJson.id && tk.title === 'Buy coffee beans'));

  const rDone = await call('POST', `${restPath}/task/done`, { id: taskJson.id });
  assert.equal((await rDone.json()).ok, true);

  // 7) Revoke kills the link immediately
  const rRev = await call('POST', '/v2/cloud/revoke', { agent: 'duet' }, { handle: 'ian', owner: true });
  assert.equal(rRev.status, 200);
  const rAfterRev = await call('GET', `${restPath}/agents`);
  assert.equal(rAfterRev.status, 401);
  const rMcpAfterRev = await call('POST', mcpPath, { jsonrpc: '2.0', id: 9, method: 'ping' });
  assert.equal(rMcpAfterRev.status, 401);
});
