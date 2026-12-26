import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { now, schema, sweep, worker } from '../bench/wake.mjs';

const index = schema.match(/CREATE INDEX IF NOT EXISTS idx_messages_wake [^;]+;/)[0];
const queries = [...worker.matchAll(/\.prepare\((['"])(SELECT [^\n]*?)\1\)/g)]
  .map(match => match[2]).filter(sql => sql.includes('FROM messages'));

async function checkMigration(t, analyzed) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec('DROP INDEX idx_messages_wake');
  // More than 200 live and 200 expired, interleaved so a handle-sorted scan changes the batch.
  const home = db.prepare('INSERT INTO homes(home_id,handle,created_at) VALUES(?,?,0)');
  for (let i = 0; i <= 40; i++) home.run('h' + i, 'u' + i);
  const msg = db.prepare("INSERT INTO messages VALUES(?,?,'h',?,'grok',?,'payload',?,?,?,NULL)");
  for (let i = 0; i < 4000; i++) {
    const user = i % 40;
    msg.run('m_' + i, 'a', 'u' + user, 'h' + user, now - 900, now + i % 3, +(i >= 1000));
  }
  // Opposing arrival and expiry order can change which eligible sender is named in the retry hint.
  db.exec("INSERT INTO wakes VALUES('u40','grok','https://example.invalid','',0)");
  msg.run('z', 'first', 'u40', 'h40', now - 120, now + 200, 0);
  msg.run('a', 'second', 'u40', 'h40', now - 120, now + 100, 0);
  // ANALYZE alone can change the existing unordered batches. Compare against each starting state.
  if (analyzed) db.exec('ANALYZE');
  const global = queries.filter(sql => sql.includes('LIMIT 200'));
  assert.equal(global.length, 2);
  const batches = () => global.map(sql => db.prepare(sql).all(...(sql.includes('created_at<=?') ? [now, now - 300] : [now])));
  const before = batches();
  assert.ok(before.every(rows => rows.length === 200));
  const plan = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' ');
  const originalPlans = global.map(plan);
  const agentLookups = queries.filter(sql => sql.includes('to_agent=?'));
  assert.equal(agentLookups.length, 4); // sweep, status, both cooldown paths
  let retryTemplate;
  const checkAlerts = async () => {
    assert.deepEqual(batches(), before);
    assert.deepEqual(global.map(plan), originalPlans);
    db.exec('SAVEPOINT retry');
    const calls = [];
    const run = sweep(db, async (url, init) => {
      calls.push({ url, ...JSON.parse(init.body) });
      return { status: 200 };
    });
    assert.deepEqual(await run(), { alerts: [], pending: 2 });
    assert.equal(calls.length, 1);
    const { from, text, ...retry } = calls[0];
    assert.deepEqual(retry, { url: 'https://example.invalid', source: 'aim-relay', event: 'retry', owner_direct: false });
    assert.match(from, /^@(first|second)$/);
    assert.ok(text.includes(from));
    const template = text.replace(from, '@sender');
    retryTemplate ??= template;
    assert.equal(template, retryTemplate);
    const retried = db.prepare('SELECT id FROM messages WHERE wakes=2 ORDER BY id').all();
    assert.deepEqual(retried.map(row => row.id), ['a', 'z']);
    db.exec('ROLLBACK TO retry; RELEASE retry');
  };
  const installed = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_messages_wake'").get();
  db.exec('BEGIN;' + index + 'ROLLBACK;');
  assert.equal(installed(), false);
  await checkAlerts();
  for (const step of [index, index, 'ANALYZE idx_messages_wake']) {
    db.exec(step);
    await checkAlerts();
    for (const sql of agentLookups) assert.match(plan(sql), /SEARCH .* USING INDEX idx_messages_wake/);
  }
  msg.run('fresh', 'a', 'u0', 'h0', now, now + 600, 0);
  db.exec("UPDATE messages SET acked=1, envelope='' WHERE id='fresh'");
  db.exec('DROP INDEX IF EXISTS idx_messages_wake');
  assert.equal(installed(), false);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE id='fresh' AND acked=1 AND envelope=''").get());
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  await checkAlerts();
}

for (const analyzed of [false, true]) {
  test(`wake migration preserves alert batches and retry eligibility (prior stats: ${analyzed})`,
    t => checkMigration(t, analyzed));
}

test('retries, first sender, alert state, recovery and a dropped webhook match the original sweep', async t => {
  async function exercise(indexed, drop) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(schema);
    if (!indexed) db.exec('DROP INDEX idx_messages_wake');
    db.exec(`
      INSERT INTO homes (home_id,handle,created_at,revoked) VALUES ('h','u',0,0),('old','u',0,1),('h2','v',0,0);
      INSERT INTO wakes VALUES ('u','grok','https://example.invalid','',0),('v','grok','hook://local','',1);
    `);
    const msg = db.prepare("INSERT INTO messages VALUES(?,?,'s',?,?,?,'',?,?,?,NULL)");
    msg.run('z','first','u','grok','h',now - 900,now + 200,0);
    msg.run('a','second','u','grok','h',now - 900,now + 100,0);
    msg.run('b','new','u','grok','h',now - 119,now + 1,0);
    msg.run('c','acked','u','grok','h',now - 1800,now + 1,1);
    msg.run('d','expired','u','grok','h',now - 1800,now,0);
    msg.run('e','revoked','u','grok','old',now - 1800,now + 1,0);
    msg.run('f','other','u','agent','h',now - 1800,now + 1,0);
    msg.run('g','other','v','grok','h2',now - 1800,now + 1,1);
    const calls = [];
    const run = sweep(db, async (_, init) => {
      calls.push(JSON.parse(init.body).from);
      if (drop) throw new Error('connection reset');
      return { status: 200 };
    });
    const result = await run();
    const retried = db.prepare('SELECT id FROM messages WHERE wakes=2 ORDER BY id').all().map(row => row.id);
    const status = db.prepare('SELECT status FROM wake_log').get().status;
    db.exec("UPDATE messages SET acked=1 WHERE to_handle='u'");
    return { ...result, calls, retried, status, recovery: await run() };
  }
  for (const drop of [false, true]) {
    const after = await exercise(true, drop);
    assert.deepEqual(after, await exercise(false, drop));
    assert.equal(after.pending, 3);
    assert.deepEqual(after.calls, ['@first']);
    assert.deepEqual(after.retried, ['a', 'z']);
    assert.equal(after.status, drop ? 'error' : '200');
    assert.equal(after.alerts.length, 2);
    assert.deepEqual(after.recovery, { alerts: ['MIM: grok picked up its waiting messages'], pending: 0 });
  }
});
