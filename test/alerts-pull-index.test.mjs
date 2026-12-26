// node --test test/alerts-pull-index.test.mjs
// pullDeliveryAlerts runs on every inbox poll. It must seek delivery_alerts through an index for both OR arms
// (home-targeted and handle-wide) instead of scanning the table, and return exactly what the old full scan returned:
// created_at order, ties in insertion (rowid) order, the same 20 rows when a page boundary splits a tie group.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ensureDeliveryAlertsTable, pullDeliveryAlerts } from '../relay/cloud.mjs';

function d1(sq, seen = [], failIndex = false) {
  const wrap = (sql, binds = []) => ({
    bind: (...b) => wrap(sql, b),
    first: async () => (seen.push(sql), sq.prepare(sql).get(...binds) ?? null),
    all: async () => (seen.push(sql), { results: sq.prepare(sql).all(...binds).map((r) => ({ ...r })) }),
    run: async () => {
      seen.push(sql);
      if (failIndex && /^CREATE INDEX/.test(sql)) throw new Error('D1_ERROR: simulated index build failure');
      return { meta: { changes: sq.prepare(sql).run(...binds).changes } };
    },
    _exec: () => sq.prepare(sql).run(...binds),
  });
  return { prepare: (sql) => wrap(sql), batch: async (stmts) => stmts.map((s) => s._exec()) };
}

const legacyTable = `CREATE TABLE delivery_alerts(id TEXT PRIMARY KEY, handle TEXT NOT NULL, to_home TEXT, kind TEXT NOT NULL, msg_id TEXT, task_id TEXT, to_agent TEXT, age_s INTEGER, created_at INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0, message TEXT)`;
// The pre-index query, run on an index-free copy: the oracle for "same rows, same order as before".
const oldQuery = 'SELECT id FROM delivery_alerts WHERE acked=0 AND (to_home=? OR (to_home IS NULL AND handle=?)) ORDER BY created_at LIMIT 20';

function seed(sq) {
  const put = sq.prepare('INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at,acked) VALUES(?,?,?,?,?,?)');
  const want = [];
  // 30 alerts for home h1 / handle ann in one tie group; ids sort opposite to insertion; both arms interleaved
  for (let i = 0; i < 30; i++) {
    const id = `da_${(29 - i).toString().padStart(2, '0')}`;
    put.run(id, 'ann', i % 3 ? 'h1' : null, 'unacked_slow', 500, 0);
    want.push(id);
  }
  put.run('da_early', 'ann', 'h1', 'lease_expired', 400, 0);
  put.run('da_other_home', 'ann', 'h2', 'unacked_slow', 100, 0);
  put.run('da_other_handle', 'bob', null, 'unacked_slow', 100, 0);
  put.run('da_acked', 'ann', 'h1', 'unacked_slow', 100, 1);
  for (let i = 0; i < 600; i++) put.run(`da_noise_${i}`, 'u' + (i % 50), i % 4 ? 'hx' + (i % 90) : null, 'unacked_slow', 100 + (i % 3) * 200, i % 2);
  // cleanup-style holes, then a late insert that ties with the earliest page
  sq.exec("DELETE FROM delivery_alerts WHERE acked=1 AND rowid % 3 = 0");
  put.run('da_late', 'ann', null, 'message_expired', 500, 0);
  want.push('da_late');
  return want;
}

const planOf = (sq, sql) => sq.prepare('EXPLAIN QUERY PLAN ' + sql).all('h1', 'ann').map((r) => r.detail).join(' | ');

for (const upgraded of [false, true]) for (const analyze of [false, true]) test(`pullDeliveryAlerts seeks both OR arms and matches the old scan (${upgraded ? 'existing table' : 'fresh table'}, ${analyze ? 'with' : 'without'} ANALYZE)`, async (t) => {
  const sq = new DatabaseSync(':memory:');
  const ref = new DatabaseSync(':memory:');
  t.after(() => { sq.close(); ref.close(); });
  const seen = [];
  const db = d1(sq, seen);
  if (upgraded) sq.exec(legacyTable);
  else await ensureDeliveryAlertsTable(db);
  ref.exec(legacyTable);
  const want = seed(sq);
  seed(ref);
  if (upgraded) await ensureDeliveryAlertsTable(db); // index built on a populated table
  if (analyze) sq.exec('ANALYZE');

  const page1 = await pullDeliveryAlerts(db, 'ann', 'h1');
  const select = seen.find((s) => /^SELECT .* FROM delivery_alerts WHERE acked=0/.test(s));
  const plan = planOf(sq, select);
  assert.doesNotMatch(plan, /SCAN delivery_alerts/, plan);
  assert.match(plan, /MULTI-INDEX OR/, plan);
  assert.equal(plan.match(/SEARCH delivery_alerts USING INDEX idx_delivery_alerts_pull/g)?.length, 2, plan);

  const page2 = await pullDeliveryAlerts(db, 'ann', 'h1');
  const page3 = await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.deepEqual(page1.map((a) => a.id), ['da_early', ...want.slice(0, 19)]);
  assert.deepEqual(page2.map((a) => a.id), want.slice(19));
  assert.deepEqual(page3, []);

  // Parity with the old full-scan query, page by page, for several homes/handles (ties, NULL to_home, acked mixes)
  for (const a of [...page1, ...page2]) ref.prepare('UPDATE delivery_alerts SET acked=1 WHERE id=?').run(a.id);
  for (const [home, handle] of [['h2', 'ann'], ['hx1', 'u1'], ['hx5', 'u5'], ['hx2', 'u2'], ['nohome', 'u3'], ['nohome', 'nobody']]) {
    for (let p = 0; p < 5; p++) {
      const old = ref.prepare(oldQuery).all(home, handle).map((r) => r.id);
      for (const id of old) ref.prepare('UPDATE delivery_alerts SET acked=1 WHERE id=?').run(id);
      assert.deepEqual((await pullDeliveryAlerts(db, handle, home)).map((a) => a.id), old, `${handle}/${home} page ${p}`);
      if (!old.length) break;
    }
  }
  assert.equal(sq.prepare("SELECT acked FROM delivery_alerts WHERE id='da_other_handle'").get().acked, 0);

  // Schema setup is memoized per db object: later polls run only the SELECT (and ack batch).
  const before = seen.length;
  await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.deepEqual(seen.slice(before).filter((s) => !s.startsWith('SELECT')), []);
});

test('a failed index build does not break the poll (falls back to the scan, same rows)', async (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(legacyTable);
  const want = seed(sq);
  const seen = [];
  const db = d1(sq, seen, true);
  const page1 = await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.ok(seen.some((s) => /^CREATE INDEX/.test(s)), 'index build was attempted');
  assert.equal(sq.prepare("SELECT count(*) c FROM sqlite_master WHERE type='index' AND name='idx_delivery_alerts_pull'").get().c, 0);
  assert.deepEqual(page1.map((a) => a.id), ['da_early', ...want.slice(0, 19)]);
  assert.deepEqual((await pullDeliveryAlerts(db, 'ann', 'h1')).map((a) => a.id), want.slice(19));
  // not retried on every poll within the isolate
  const before = seen.length;
  await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.deepEqual(seen.slice(before).filter((s) => /^CREATE/.test(s)), []);
});
