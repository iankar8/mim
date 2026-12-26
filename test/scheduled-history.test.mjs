// Run with node --test test/scheduled-history.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const relay = file => readFileSync(new URL('../relay/' + file, import.meta.url), 'utf8');
const schema = relay('schema.sql');
const worker = relay('worker.js');
const tasks = worker.match(/SELECT id,handle,creator_agent,[^\n]+? FROM tasks WHERE state=[^\n]+? LIMIT 200/g);
const outages = worker.match(/SELECT \* FROM outages WHERE ended_at IS NULL/)[0];

test('scheduled scans skip completed history without changing either 200-task batch or open outage order', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  assert.equal(tasks.length, 2);
  const queries = [
    ...tasks.map(sql => [sql, 'idx_tasks_sweep', 1000]),
    [outages, 'idx_outages_open'],
  ];
  const indexes = new Set(queries.map(([, name]) => name));
  const plan = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' ');
  function checkPlans() {
    for (const [sql, name, ...args] of queries) {
      const detail = plan(sql, ...args);
      assert.ok(detail.includes(name), detail);
    }
  }
  checkPlans();
  const ddl = [...indexes].map(name => schema.match(new RegExp('CREATE INDEX IF NOT EXISTS ' + name + ' [^;]+;'))[0]);
  for (const name of indexes) db.exec('DROP INDEX ' + name);

  // Interleave states, ties, exclusions and future dates. IDs run backwards.
  // Some homes have multiple open outages, so the order of those rows matters.
  db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<12000)
    INSERT INTO tasks(id,handle,creator_agent,to_agent,state,created_at,lease_until)
    SELECT 't_'||(12001-i), 'owner'||(i%31), 'codex', CASE WHEN i%7=0 THEN 'me' ELSE 'duet' END,
      CASE WHEN i%10=0 THEN 'claimed' WHEN i%10=1 THEN 'open' WHEN i%3=0 THEN 'failed' ELSE 'done' END,
      CASE WHEN i%17=0 THEN 1001 ELSE 1000 END, 998+(i*13)%3 FROM seq;
    INSERT INTO outages(home_id,handle,started_at,ended_at)
    SELECT 'home'||(rowid%9), handle, created_at, CASE WHEN rowid%100=0 THEN NULL ELSE 1000 END FROM tasks;`);
  const snapshot = () => queries.map(([sql, , ...args]) => db.prepare(sql).all(...args));
  const original = snapshot();
  assert.deepEqual(original.map(rows => rows.length), [200, 200, 120]);
  for (const sql of tasks) {
    const page = db.prepare(sql.replace('LIMIT 200', 'LIMIT 201')).all(1000);
    assert.equal(page.length, 201);
    assert.equal(page[199].created_at, page[200].created_at);
  }
  for (const create of ddl) {
    db.exec(create);
    db.exec(create);
    assert.deepEqual(snapshot(), original);
  }
  for (const sql of ['ANALYZE idx_tasks_sweep', 'ANALYZE idx_outages_open', 'ANALYZE']) {
    db.exec(sql);
    checkPlans();
    assert.deepEqual(snapshot(), original);
  }
  db.exec(`UPDATE tasks SET state='done' WHERE rowid<100;
    UPDATE tasks SET state='claimed',lease_until=999 WHERE rowid=1;
    UPDATE tasks SET state='open',created_at=1000 WHERE rowid=2;
    UPDATE outages SET ended_at=1001 WHERE id=100;
    UPDATE outages SET ended_at=NULL WHERE id=1;`);
  const changed = snapshot();
  assert.deepEqual(changed.map(rows => rows[0].id), ['t_12000', 't_11999', 1]);
  for (const name of indexes) {
    db.exec('DROP INDEX ' + name);
    assert.deepEqual(snapshot(), changed);
  }
});
