// node --test test/channel-replay.test.mjs
// MIM_BENCH=1 node --test test/channel-replay.test.mjs also reports warm SQLite CPU time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const relay = file => readFileSync(new URL('../relay/' + file, import.meta.url), 'utf8');
const schema = relay('schema.sql');
const index = schema.match(/CREATE INDEX IF NOT EXISTS idx_chan_replay [^;]+;/)[0];
const select = relay('worker.js').match(/prepare\('(SELECT seq,blob FROM chan_msgs [^']+)'\)/)[1];

test('channel replay seeks by mailbox, direction and cursor on new and upgraded databases', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  const plan = () => db.prepare('EXPLAIN QUERY PLAN ' + select).all('target', 'up', 2, 100).map(r => r.detail).join(' ');
  assert.match(plan(), /idx_chan_replay/);
  db.exec('DROP INDEX idx_chan_replay');
  const put = db.prepare('INSERT INTO chan_msgs(chan,dir,blob,created_at) VALUES(?,?,?,?)');
  put.run('target', 'up', 'seen', 101);
  put.run('target', 'up', 'cursor', 101);
  put.run('target', 'up', 'expired', 100);
  put.run('other', 'up', 'other mailbox', 101);
  put.run('target', 'down', 'other direction', 101);
  for (let i = 0; i < 53; i++) put.run('target', 'up', String(i), 101);
  const get = after => db.prepare(select).all('target', 'up', after, 100);
  const before = get(2);
  db.exec(index);
  db.exec(index);
  assert.match(plan(), /idx_chan_replay .*rowid>\?/);
  assert.doesNotMatch(plan(), /TEMP B-TREE/);
  const page = get(2);
  assert.deepEqual(page, before);
  assert.equal(page.length, 50);
  assert.deepEqual(get(2), page); // lost response, retry with the same cursor
  const tail = get(page.at(-1).seq);
  assert.deepEqual([...page, ...tail].map(x => x.blob), Array.from({length: 53}, (_, i) => String(i)));
  assert.deepEqual(get(tail.at(-1).seq), []);
});

if (process.env.MIM_BENCH === '1') test('local replay costs with 100k retained rows across 500 channels', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec('DROP INDEX idx_chan_replay');
  db.exec(`WITH RECURSIVE rows(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM rows WHERE n<99999)
    INSERT INTO chan_msgs(chan,dir,blob,created_at)
    SELECT printf('mailbox_%016d', n%500), CASE WHEN n/500%2=0 THEN 'down' ELSE 'up' END,
           printf('%0256d', n), 101 FROM rows`);
  const mailbox = 'mailbox_0000000000000000';
  const put = db.prepare('INSERT INTO chan_msgs(chan,dir,blob,created_at) VALUES(?,?,?,?)');
  for (const phase of ['before', 'after']) {
    if (phase === 'after') db.exec(index);
    const query = db.prepare(select);
    const median = (fn, rollback = false) => {
      const samples = [];
      for (let i = 0; i < 12; i++) {
        if (rollback) db.exec('SAVEPOINT writes');
        const start = process.cpuUsage();
        fn();
        const {user, system} = process.cpuUsage(start);
        if (rollback) db.exec('ROLLBACK TO writes; RELEASE writes');
        if (i) samples.push(user + system);
      }
      return samples.sort((a, b) => a - b)[5];
    };
    for (const [cursor, count] of [[0, 50], [90000, 10], [99501, 0], [100000, 0]]) {
      const read = () => query.all(mailbox, 'up', cursor, 100);
      assert.equal(read().length, count);
      t.diagnostic(`${phase} cursor=${cursor} results=${count} median=${median(read)} us`);
    }
    const payload = 'x'.repeat(256);
    const write = () => {
      for (let i = 0; i < 500; i++) put.run('mailbox_' + String(i).padStart(16, '0'), 'up', payload, 101);
    };
    t.diagnostic(`${phase} 500 inserts excluding rollback median=${median(write, true)} us`);
  }
});
