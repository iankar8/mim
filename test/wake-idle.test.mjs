import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { now, schema, sweep } from '../bench/wake.mjs';

function fixture(t, indexed = true) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  if (!indexed) db.exec('DROP INDEX idx_messages_wake');
  const reads = [], calls = [];
  const run = sweep({
    prepare(sql) {
      const q = db.prepare(sql);
      return {
        get: (...args) => q.get(...args),
        run: (...args) => q.run(...args),
        all(...args) {
          const rows = q.all(...args);
          reads.push({ args, rows });
          return rows;
        },
      };
    },
  }, async (url, { body }) => {
    calls.push([url, JSON.parse(body).from]);
    return { status: 200 };
  });
  const message = db.prepare("INSERT INTO messages VALUES(?,?,'s',?,?,?,'',?,?,0,NULL)");
  const add = (id, handle, agent, age = 0) =>
    message.run(id, id, handle, agent, handle, now - age, now + 600);
  return { db, run, add, reads, calls };
}

for (const indexed of [false, true]) {
  test(`idle registrations take one read and active pairs keep registration order (index: ${indexed})`, async t => {
    const { db, run, add, reads, calls } = fixture(t, indexed);
    db.exec(`
      WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<1000)
        INSERT INTO wakes SELECT 'u'||i,'codex','https://example.invalid/'||i,'',0 FROM ids;
      INSERT INTO homes(home_id,handle,created_at) SELECT handle,handle,0 FROM wakes;
    `);
    assert.deepEqual(await run(), { alerts: [], pending: 0 });
    assert.deepEqual(reads, [{ args: [], rows: [] }]);
    reads.length = 0;
    db.exec("INSERT INTO wakes VALUES ('u2','other','hook://local','',0)");
    add('first', 'u2', 'codex', 120);
    add('copy', 'u2', 'codex', 120);
    add('second', 'u10', 'codex', 120);
    add('hook', 'u2', 'other', 1800);
    add('unregistered', 'u10', 'other', 1800);
    assert.deepEqual(await run(), { alerts: ['MIM: other has not picked up a message for 30 min'], pending: 4 });
    assert.equal(reads[0].rows.length, 3);
    for (const row of reads[0].rows) assert.ok(!('key' in row || 'url' in row));
    assert.deepEqual(reads.slice(1).map(r => r.args), [
      ['u2', 'codex', now], ['u10', 'codex', now], ['u2', 'other', now],
    ]);
    assert.deepEqual(calls, [
      ['https://example.invalid/2', '@first'], ['https://example.invalid/10', '@second'],
    ]);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE wakes=2').get().n, 3);
  });
}

test('a prior retry can change eligibility or deliver a fresh message before the next check', async t => {
  const { db, add } = fixture(t);
  db.exec(`
    INSERT INTO wakes VALUES ('start','codex','https://example.invalid/start','',0),
      ('ack','codex','hook://local','',1), ('expired','codex','hook://local','',0),
      ('revoked','codex','hook://local','',0), ('busy','codex','hook://local','',1),
      ('late','codex','https://example.invalid/late','',0),
      ('old','codex','https://example.invalid/old','',0);
    INSERT INTO homes(home_id,handle,created_at) SELECT handle,handle,0 FROM wakes;
  `);
  add('trigger', 'start', 'codex', 120);
  for (const name of ['ack', 'expired', 'revoked']) add(name, name, 'codex', 1800);
  const calls = [];
  const run = sweep(db, async (url, { body }) => {
    calls.push(JSON.parse(body).from);
    if (url.endsWith('/start')) {
      db.exec(`UPDATE messages SET acked=1 WHERE id='ack';
        UPDATE messages SET expires_at=${now} WHERE id='expired';
        UPDATE homes SET revoked=1 WHERE home_id='revoked';`);
      add('busy', 'busy', 'codex');
      add('late', 'late', 'codex');
      // An already old row committed after selection is due on the next sweep.
      add('delayed', 'old', 'codex', 120);
    }
    return { status: 200 };
  });
  assert.deepEqual(await run(), { alerts: ['MIM: codex picked up its waiting messages'], pending: 2 });
  assert.deepEqual(db.prepare('SELECT handle FROM wakes WHERE alerted=1').all().map(r => r.handle), ['busy']);
  assert.deepEqual(calls, ['@trigger']);
  assert.deepEqual(await run(), { alerts: [], pending: 4 });
  assert.deepEqual(calls, ['@trigger', '@delayed']);
  db.exec('UPDATE messages SET created_at=created_at-120');
  assert.deepEqual(await run(), { alerts: [], pending: 4 });
  assert.deepEqual(calls, ['@trigger', '@delayed', '@late']);
});
