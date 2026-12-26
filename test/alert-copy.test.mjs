// MIM_BENCH=1 node --test test/alert-copy.test.mjs includes a local SQLite comparison.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {findAckedCopy} from '../relay/cloud.mjs';

const schema = readFileSync(new URL('../relay/schema.sql', import.meta.url), 'utf8');
const migration = schema.match(/CREATE INDEX IF NOT EXISTS idx_messages_alert_copy [^;]+;/)[0];
const id = 'm_0123456789abcdef0123456789abcdef';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(schema);
  const put = sql.prepare("INSERT INTO messages (id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES (?, 'a','sender','b','codex','home','',1,1000,?)");
  const db = {prepare(statement) {
    return {bind(...args) {
      db.plan = () => sql.prepare('EXPLAIN QUERY PLAN ' + statement).all(...args).map(r => r.detail).join(' ');
      return {first: () => sql.prepare(statement).get(...args) ?? null};
    }};
  }};
  return {sql, db, put};
}

test('acknowledged siblings keep SQLite LIKE semantics across upgrade and rollback', async t => {
  const {sql, db, put} = fixture(t);
  const old = sql.prepare('SELECT 1 FROM messages WHERE id LIKE ? AND acked=1 LIMIT 1');
  const cases = [
    [id, id, true],
    [id, 'M🌵' + id.slice(2).toUpperCase(), true], // _ consumes one code point.
    [id, 'mX' + id.slice(2), true],
    [id, 'mXY' + id.slice(2), false],
    [id, 'm_f' + id.slice(3), false], // Same suffix, separate message.
    [id, id + 'f', false],
    [id.slice(0, -1) + '%', id + 'ff', true], // Correct length, but % spans multiple characters.
    ['m_fanout001', 'M-fanout001', true],
    ['m_legacy%', 'MXlegacy42', true],
    ['special_1', 'SpecialX1', true],
    ['café', 'CAFÉ', false], // SQLite LIKE folds ASCII only.
    ['custom', 'custom2', false],
  ];
  for (const step of ['DROP INDEX idx_messages_alert_copy', migration, migration, 'DROP INDEX idx_messages_alert_copy']) {
    sql.exec(step);
    for (const [message, sibling, expected] of cases) {
      sql.exec('DELETE FROM messages');
      put.run(sibling + ':home', 1);
      assert.equal(!!old.get(message + ':%'), expected);
      assert.equal(Boolean(await findAckedCopy(db, message)), expected);
      if (step === migration && message === id) assert.match(db.plan(), /SEARCH messages USING INDEX idx_messages_alert_copy/);
    }
  }
});

test('each lookup sees later acknowledgements, deletions and database failures', async t => {
  const {sql, db, put} = fixture(t);
  put.run(id + ':home', 0);
  assert.equal(await findAckedCopy(db, id), null);
  sql.exec("UPDATE messages SET acked=1, envelope=''");
  assert.ok(await findAckedCopy(db, id));
  sql.exec('DELETE FROM messages');
  assert.equal(await findAckedCopy(db, id), null);
  sql.exec('DROP TABLE messages');
  await assert.rejects(async () => findAckedCopy(db, id), /no such table/);
});

if (process.env.MIM_BENCH === '1') test('200 sibling checks with 50k retained messages', async t => {
  const {sql, db, put} = fixture(t);
  sql.exec('DROP INDEX idx_messages_alert_copy');
  const key = i => 'm_' + i.toString(16).padStart(32, '0');
  const pending = Array.from({length: 200}, (_, i) => key(50000 + i));
  sql.exec('BEGIN');
  for (let i = 0; i < 50000; i++) put.run(key(i) + ':h_1111111111111111', 1);
  for (const [i, message] of pending.entries()) {
    put.run(message + ':h_2222222222222222', 0);
    if (i % 10 === 0) put.run(message + ':h_3333333333333333', 1);
  }
  sql.exec('COMMIT');
  for (const phase of ['before', 'after']) {
    if (phase === 'after') sql.exec(migration);
    const start = process.cpuUsage();
    for (const [i, message] of pending.entries()) {
      const result = phase === 'before'
        ? db.prepare('SELECT 1 FROM messages WHERE id LIKE ? AND acked=1 LIMIT 1').bind(message + ':%').first()
        : await findAckedCopy(db, message);
      assert.equal(Boolean(result), i % 10 === 0);
    }
    const {user, system} = process.cpuUsage(start);
    t.diagnostic(`${phase} — ${(user + system) / 1000} ms CPU, ${db.plan()}`);
  }
});
