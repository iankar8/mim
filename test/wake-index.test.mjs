import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { now, schema, sweep, worker } from '../bench/wake.mjs';

const index = schema.match(/CREATE INDEX IF NOT EXISTS idx_messages_wake [^;]+;/)[0];
const queries = [...worker.matchAll(/\.prepare\((['"])(SELECT [^\n]*?)\1\)/g)]
  .map(match => match[2]).filter(sql => sql.includes('FROM messages'));

test('only agent lookups use the wake index, preserving both global alert batches', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec('DROP INDEX idx_messages_wake');
  // More than 200 live and 200 expired, interleaved so a handle-sorted scan changes the batch.
  const msg = db.prepare("INSERT INTO messages VALUES(?, 'a','h',?, 'grok','h','',?,?,0,NULL)");
  for (let i = 0; i < 500; i++) msg.run('m_' + i, 'u' + (i % 7), now - 900, now + i % 2);
  const global = queries.filter(sql => sql.includes('LIMIT 200'));
  assert.equal(global.length, 2);
  const batches = () => global.map(sql => db.prepare(sql).all(...(sql.includes('created_at<=?') ? [now, now - 300] : [now])));
  const before = batches();
  assert.ok(before.every(rows => rows.length === 200));
  db.exec(index);
  db.exec(index); // Safe to apply twice to an existing database.
  assert.deepEqual(batches(), before);
  const plan = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' ');
  for (const sql of global) assert.doesNotMatch(plan(sql), /idx_messages_wake/);
  const agentLookups = queries.filter(sql => sql.includes('to_agent=?'));
  assert.equal(agentLookups.length, 4); // sweep, status, both cooldown paths
  for (const sql of agentLookups) assert.match(plan(sql), /SEARCH .* USING INDEX idx_messages_wake/);
});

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
