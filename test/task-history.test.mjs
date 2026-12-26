// Run with MIM_BENCH=1 node --test test/task-history.test.mjs for local timings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const read = name => readFileSync(new URL('../relay/' + name, import.meta.url), 'utf8');
const schema = read('schema.sql');
const [history, active] = ['history', 'active'].map(name =>
  schema.match(new RegExp('CREATE INDEX IF NOT EXISTS idx_tasks_' + name + ' [^;]+;'))[0]);
const worker = read('worker.js');
const cloud = read('cloud.mjs');
const list = worker.match(/SELECT id,creator_agent,[^\n]+? FROM tasks WHERE handle=\? ORDER BY created_at DESC LIMIT 100/)[0];
const context = cloud.match(/SELECT id,creator_agent,[^\n]+? FROM tasks WHERE handle=\? AND state [^\n]+? LIMIT \?/)[0];
const sweeps = worker.match(/SELECT id,handle,creator_agent,[^\n]+? FROM tasks WHERE state=[^\n]+? LIMIT 200/g);

// A quarter of tasks belong to one busy account. Seven share each timestamp,
// including ties across the last row of both the 100-task and 15-open pages.
const insert = `WITH RECURSIVE seq(i) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT i+1 FROM seq WHERE i<?)
  INSERT INTO tasks(id,handle,creator_agent,to_agent,state,created_at,fail_reason)
  SELECT 't_'||i, CASE WHEN i%4=0 THEN 'busy' ELSE 'user'||(i%4999) END, 'codex','duet',
    CASE WHEN ? THEN 'open' WHEN (i/28)%13=0 THEN CASE WHEN i%8=0 THEN 'claimed' ELSE 'open' END
         WHEN i%7=0 THEN 'failed' ELSE 'done' END,
    1700000000+i/28, CASE WHEN i%7=0 THEN 'reason' END FROM seq`;

function measure(fn) {
  fn();
  const times = Array.from({ length: 15 }, () => {
    const start = performance.now();
    const cpu = process.cpuUsage();
    fn();
    const { user, system } = process.cpuUsage(cpu);
    return { wallMs: performance.now() - start, cpuMs: (user + system) / 1000 };
  });
  const median = key => +times.map(r => r[key]).sort((a, b) => a - b)[7].toFixed(4);
  return { wallMs: median('wallMs'), cpuMs: median('cpuMs') };
}

test('staged task indexes and rollback preserve both full 200-row sweep batches', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec('DROP INDEX idx_tasks_history; DROP INDEX idx_tasks_active; ALTER TABLE tasks ADD COLUMN fail_reason TEXT');
  db.prepare(insert).run(1, 1000, 1);
  db.exec(`UPDATE tasks SET state='claimed', claimed_by='duet',
    lease_until=CASE WHEN rowid%7=0 THEN 1900000000 ELSE 1600000000 END WHERE rowid%3=0;
    UPDATE tasks SET state='done' WHERE rowid%5=0;
    UPDATE tasks SET to_agent='me' WHERE rowid%11=0;`);
  const rows = sql => db.prepare(sql).all(1800000000);
  for (const sql of sweeps) assert.equal(rows(sql.replace('LIMIT 200', 'LIMIT 201')).length, 201);
  const snapshot = () => ({
    batches: sweeps.map(rows),
    history: db.prepare(list).all('busy'),
    active: db.prepare(context).all('busy', 15),
  });
  const original = snapshot();
  assert.deepEqual(original.batches.map(batch => batch.length), [200, 200]);
  for (const step of [history, 'ANALYZE idx_tasks_history', active, 'ANALYZE idx_tasks_active',
    'DROP INDEX idx_tasks_active', 'DROP INDEX idx_tasks_history']) {
    db.exec(step);
    assert.deepEqual(snapshot(), original, step);
    if (step === 'DROP INDEX idx_tasks_active') {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + list).all('busy').map(row => row.detail).join(' ');
      assert.match(plan, /SEARCH tasks USING INDEX idx_tasks_history/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
    }
  }
});

const benchmark = process.env.MIM_BENCH === '1';
for (const n of benchmark ? [1000, 100000] : [1000]) {
  test(`task indexes preserve account, order, limits and sweeps (${n} tasks)`, t => {
    assert.ok(cloud.includes(list));
    assert.equal(sweeps.length, 2);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const drop = 'DROP INDEX idx_tasks_history; DROP INDEX idx_tasks_active;';
    db.exec(schema);
    db.exec(drop); // reproduce an existing unindexed database
    db.exec('ALTER TABLE tasks ADD COLUMN fail_reason TEXT'); // ensureTasksSchema
    db.prepare(insert).run(1, n, 0);
    const cases = [[list, 'busy'], [list, 'user1'], [list, 'absent'], [context, 'busy', 15],
      ...sweeps.map(sql => [sql, 1800000000])];
    const before = cases.map(([sql, ...args]) => db.prepare(sql).all(...args));
    assert.equal(before[0].length, 100);
    assert.ok(before[1].length > 0 && before[1].length < 100);
    assert.deepEqual(before[2], []);
    assert.equal(before[3].length, 15);
    for (const i of [0, 3]) {
      const [sql, ...args] = cases[i];
      const next = db.prepare(sql + ' OFFSET ' + before[i].length).get(...args);
      assert.equal(before[i].at(-1).created_at, next.created_at);
    }

    function verifyRows() {
      for (const [i, [sql, ...args]] of cases.entries()) {
        assert.deepEqual(db.prepare(sql).all(...args), before[i]);
      }
    }

    function verifyPlans() {
      for (const [sql, ...args] of cases.slice(0, 4)) {
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' ');
        assert.match(plan, sql === list ? /SEARCH tasks USING INDEX idx_tasks_history/ : /SEARCH tasks USING INDEX idx_tasks_active/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
      }
      // A planner with different statistics must not be free to use either
      // per-account index for a global sweep with an unordered LIMIT.
      for (const sql of sweeps) {
        for (const index of ['idx_tasks_history', 'idx_tasks_active']) {
          const forced = sql.replace('FROM tasks', 'FROM tasks INDEXED BY ' + index);
          assert.throws(() => db.prepare(forced), /no query solution/);
        }
      }
    }

    function bench(arm) {
      if (!benchmark) return;
      const [busy, light, , open] = cases.slice(0, 4).map(([sql, ...args]) => {
        const stmt = db.prepare(sql);
        return measure(() => stmt.all(...args));
      });
      const bytes = db.prepare('SELECT page_count*page_size AS n FROM pragma_page_count,pragma_page_size').get().n;
      const write = db.prepare(insert);
      const insert1000 = measure(() => {
        db.exec('BEGIN');
        write.run(n + 1, n + 1000, 1); // all new tasks start open
        db.exec('ROLLBACK');
      });
      t.diagnostic(JSON.stringify({ n, arm, bytes, medians: { busy, light, open, insert1000 } }));
    }

    bench('before');
    db.exec(history);
    bench('history');
    db.exec(active);
    db.exec(history + active); // safe to reapply
    verifyRows();
    verifyPlans();
    bench('both');
    db.exec('ANALYZE');
    verifyRows();
    verifyPlans();
    db.exec(drop + active + history);
    // In reverse order SQLite may prefer history for context until ANALYZE.
    verifyRows();
    db.exec('ANALYZE');
    verifyRows();
    verifyPlans();
    db.exec("UPDATE tasks SET state='done' WHERE handle='busy'");
    assert.deepEqual(db.prepare(context).all('busy', 15), []);
    db.prepare("UPDATE tasks SET state='open' WHERE id=?").run(before[0][0].id);
    assert.deepEqual(db.prepare(context).all('busy', 15).map(r => r.id), [before[0][0].id]);
  });
}
