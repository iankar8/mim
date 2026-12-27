// node --test test/alerts-pull-index.test.mjs
// pullDeliveryAlerts runs on every inbox poll. It must seek delivery_alerts through an index for both OR arms
// (home-targeted and handle-wide) instead of scanning the table, and return exactly what the old full scan returned:
// created_at order, ties in insertion (rowid) order, the same 20 rows when a page boundary splits a tie group.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ensureDeliveryAlertsTable, pullDeliveryAlerts } from '../relay/cloud.mjs';
import { installAlertIndex } from '../relay/install-alert-index.mjs';

// Capture the actual SQL sent to D1 and mirror its transaction for local tests.
const statements = installAlertIndex({ prepare: sql => sql, batch: parts => parts });
const migration = statements.join(';\n') + ';';
const rollback = 'DROP INDEX IF EXISTS idx_delivery_alerts_pending';

function d1(sq, seen = []) {
  const wrap = (sql, binds = []) => ({
    bind: (...b) => wrap(sql, b),
    first: async () => (seen.push(sql), sq.prepare(sql).get(...binds) ?? null),
    all: async () => (seen.push(sql), { results: sq.prepare(sql).all(...binds).map((r) => ({ ...r })) }),
    run: async () => {
      seen.push(sql);
      return { meta: { changes: sq.prepare(sql).run(...binds).changes } };
    },
    _exec: () => sq.prepare(sql).run(...binds),
  });
  return { prepare: (sql) => wrap(sql), batch: async (stmts) => stmts.map((s) => s._exec()) };
}

const legacyTable = `CREATE TABLE delivery_alerts(id TEXT PRIMARY KEY, handle TEXT NOT NULL, to_home TEXT, kind TEXT NOT NULL, msg_id TEXT, task_id TEXT, to_agent TEXT, age_s INTEGER, created_at INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0, message TEXT)`;
// The pre-index query, run on an index-free copy: the oracle for "same rows, same order as before".
const oldQuery = 'SELECT id,kind,msg_id,task_id,to_agent,age_s,created_at,message FROM delivery_alerts WHERE acked=0 AND (to_home=? OR (to_home IS NULL AND handle=?)) ORDER BY created_at LIMIT 20';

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
  put.run('da_unknown_status', 'ann', 'h1', 'unacked_slow', 100, 2);
  for (let i = 0; i < 600; i++) put.run(`da_noise_${i}`, 'u' + (i % 50), i % 4 ? 'hx' + (i % 90) : null, 'unacked_slow', 100 + (i % 3) * 200, i % 2);
  // cleanup-style holes, then a late insert that ties with the earliest page
  sq.exec("DELETE FROM delivery_alerts WHERE acked=1 AND rowid % 3 = 0");
  put.run('da_late', 'ann', null, 'message_expired', 500, 0);
  want.push('da_late');
  return want;
}

const planOf = (sq, sql) => sq.prepare('EXPLAIN QUERY PLAN ' + sql).all('h1', 'ann').map((r) => r.detail).join(' | ');

test('an unindexed poll discards each acknowledged alert before checking either destination', async (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  const db = d1(sq);
  await ensureDeliveryAlertsTable(db);
  sq.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
           INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at,acked)
           SELECT i,'ann',CASE WHEN i%2=0 THEN 'h1' END,'unacked_slow',500,1 FROM n`);
  // A view counts column evaluations without relying on elapsed time or SQLite opcode numbers.
  let ackChecks = 0, homeChecks = 0;
  sq.function('read_ack', (v) => { ackChecks++; return v; });
  sq.function('read_home', (v) => { homeChecks++; return v; });
  sq.exec(`CREATE TEMP VIEW delivery_alerts AS
    SELECT rowid,id,handle,read_home(to_home) AS to_home,kind,msg_id,task_id,to_agent,age_s,
           created_at,read_ack(acked) AS acked,message FROM main.delivery_alerts`);
  assert.deepEqual(await pullDeliveryAlerts(db, 'ann', 'h1'), []);
  assert.equal(ackChecks, 1000);
  assert.equal(homeChecks, 0);
});

test('a single busy home still gets both index searches after ANALYZE', async (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(migration);
  sq.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
           INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at,acked)
           SELECT i,'u'||(i%31),CASE WHEN i%4<>0 THEN 'h1' END,'unacked_slow',i%6,0 FROM n;
           ANALYZE`);
  const seen = [];
  assert.deepEqual(await pullDeliveryAlerts(d1(sq, seen), 'missing', 'other'), []);
  const select = seen.find((s) => /^SELECT .* FROM delivery_alerts/.test(s));
  const plan = planOf(sq, select);
  assert.equal(plan.match(/SEARCH delivery_alerts USING INDEX idx_delivery_alerts_pending/g)?.length, 2, plan);
});

test('a first poll before migration creates the same table as the migration, without an index build', async (t) => {
  const sq = new DatabaseSync(':memory:');
  const migrated = new DatabaseSync(':memory:');
  t.after(() => { sq.close(); migrated.close(); });
  const seen = [];
  assert.deepEqual(await pullDeliveryAlerts(d1(sq, seen), 'ann', 'h1'), []);
  assert.equal(seen.some((s) => /CREATE INDEX/i.test(s)), false);
  migrated.exec(migration);
  const columns = (db) => db.prepare('PRAGMA table_info(delivery_alerts)').all();
  assert.deepEqual(columns(sq), columns(migrated));
  const indexCount = () => sq.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='idx_delivery_alerts_pending'").get().n;
  assert.equal(indexCount(), 0);
  sq.exec(migration);
  assert.equal(indexCount(), 1);
});

for (const upgraded of [false, true]) for (const analyze of [false, true]) test(`pullDeliveryAlerts seeks both OR arms and matches the old scan (${upgraded ? 'existing table' : 'fresh table'}, ${analyze ? 'with' : 'without'} ANALYZE)`, async (t) => {
  const sq = new DatabaseSync(':memory:');
  const ref = new DatabaseSync(':memory:');
  t.after(() => { sq.close(); ref.close(); });
  const seen = [];
  const db = d1(sq, seen);
  if (upgraded) sq.exec(legacyTable);
  else sq.exec(migration); // also works before the first Worker request
  ref.exec(legacyTable);
  const want = seed(sq);
  seed(ref);
  sq.exec(migration); // populated upgrade or reapplication
  await ensureDeliveryAlertsTable(db);
  assert.equal(seen.some((s) => /CREATE INDEX/i.test(s)), false);
  if (analyze) sq.exec('ANALYZE');

  // A mixed-version worker using the old query should keep the original tied rows.
  assert.doesNotMatch(planOf(sq, oldQuery), /idx_delivery_alerts_pending/);
  assert.deepEqual(sq.prepare(oldQuery).all('h1', 'ann'), ref.prepare(oldQuery).all('h1', 'ann'));
  const page1 = await pullDeliveryAlerts(db, 'ann', 'h1');
  const select = seen.find((s) => /^SELECT .* FROM delivery_alerts/.test(s));
  const plan = planOf(sq, select);
  assert.doesNotMatch(plan, /SCAN delivery_alerts/, plan);
  assert.match(plan, /MULTI-INDEX OR/, plan);
  assert.equal(plan.match(/SEARCH delivery_alerts USING INDEX idx_delivery_alerts_pending/g)?.length, 2, plan);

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
  assert.equal(sq.prepare("SELECT acked FROM delivery_alerts WHERE id='da_unknown_status'").get().acked, 2);

  // Schema setup is memoized per db object: later polls run only the SELECT (and ack batch).
  const before = seen.length;
  await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.deepEqual(seen.slice(before).filter((s) => !s.startsWith('SELECT')), []);
});

test('a failed offline migration leaves polls on the scan without a build or retry', async (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(legacyTable);
  const want = seed(sq);
  const seen = [];
  sq.exec('PRAGMA query_only=ON');
  assert.throws(() => sq.exec(migration), /readonly/);
  sq.exec('PRAGMA query_only=OFF');
  const db = d1(sq, seen);
  const page1 = await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.equal(seen.some((s) => /CREATE INDEX/i.test(s)), false);
  assert.equal(sq.prepare("SELECT count(*) c FROM sqlite_master WHERE type='index' AND name='idx_delivery_alerts_pending'").get().c, 0);
  assert.deepEqual(page1.map((a) => a.id), ['da_early', ...want.slice(0, 19)]);
  assert.deepEqual((await pullDeliveryAlerts(db, 'ann', 'h1')).map((a) => a.id), want.slice(19));
  // not retried on every poll within the isolate
  const before = seen.length;
  await pullDeliveryAlerts(db, 'ann', 'h1');
  assert.deepEqual(seen.slice(before).filter((s) => /^CREATE/.test(s)), []);
});

test('a deployment and rollback can split a tied page without losing or reordering alerts', async (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(legacyTable.replace(', message TEXT', '')); // predates the lazy message-column upgrade
  const want = seed(sq);
  const seen = [];
  const db = d1(sq, seen);
  await ensureDeliveryAlertsTable(db);
  assert.equal(seen.some((s) => /CREATE INDEX/i.test(s)), false);
  const expected = sq.prepare(oldQuery).all('h1', 'ann').map(r => r.id);
  sq.exec(migration);
  assert.deepEqual((await pullDeliveryAlerts(db, 'ann', 'h1')).map(r => r.id), expected);
  sq.exec(rollback);
  sq.exec(rollback);
  const next = sq.prepare(oldQuery).all('h1', 'ann').map(r => r.id);
  assert.deepEqual(next, want.slice(19));
  // The new Worker still runs after the drop. Cold isolates must leave the index dropped.
  assert.deepEqual((await pullDeliveryAlerts(d1(sq, seen), 'ann', 'h1')).map(r => r.id), next);
  assert.equal(seen.some((s) => /CREATE INDEX/i.test(s)), false);
  assert.match(planOf(sq, oldQuery), /SCAN delivery_alerts/);
  assert.deepEqual(sq.prepare(oldQuery).all('h1', 'ann'), []);
});

// Use a single batch transaction, including for the failure path. The guard
// must disappear on success and leave the original schema intact on refusal.
function install(sq, stopAfter) {
  let batches = 0;
  installAlertIndex({
    prepare: sql => sql,
    batch(parts) {
      assert.equal(++batches, 1);
      sq.exec('BEGIN IMMEDIATE');
      try {
        for (const [i,sql] of parts.entries()) {
          sq.exec(sql);
          if (i + 1 === stopAfter) throw new Error('interrupted');
        }
        sq.exec('COMMIT');
      } catch (e) {
        sq.exec('ROLLBACK');
        throw e;
      }
    },
  });
  assert.equal(batches, 1);
}

const objects = sq => sq.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();

test('every interrupted setup is atomic on fresh and populated stores', (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  for (const populated of [false,true]) {
    if (populated) { sq.exec(legacyTable); seed(sq); }
    const before = objects(sq);
    for (let n = 1; n <= statements.length; n++) {
      assert.throws(() => install(sq, n), /interrupted/);
      assert.deepEqual(objects(sq), before);
    }
  }
  install(sq);
  assert.equal(objects(sq).some(r => r.name === '_mim_alert_index_guard'), false);
});

test('bounds include acked rows and UTF-8 bytes, but an installed index can grow', async (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(legacyTable);
  const add = sq.prepare("INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at,acked) VALUES(?,?,?,'unacked_slow',100,?)");
  for (let i=0; i<1023; i++) add.run('acked'+i, 'a', null, 1);
  add.run('first', 'é'.repeat(512), 'h', 0); // 1,025 bytes across the two columns
  const absent = objects(sq);
  assert.throws(() => install(sq), /alert_index_exceeds/);
  assert.deepEqual(objects(sq), absent);
  sq.exec("UPDATE delivery_alerts SET to_home=NULL WHERE id='first'");
  install(sq); // 1,024 rows and 1,024 key bytes
  add.run('last','ann','h1',0);
  const present = objects(sq);
  install(sq);
  assert.deepEqual(objects(sq), present);
  sq.exec(rollback);
  assert.throws(() => install(sq), /alert_index_exceeds/);
  assert.deepEqual(objects(sq), absent);
  assert.deepEqual((await pullDeliveryAlerts(d1(sq), 'ann', 'h1')).map(r => r.id), ['last']);
  assert.deepEqual(objects(sq), absent);
});

test('refuse the incompatible draft or another index using the same name without changing either', (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(legacyTable);
  for (const name of ['idx_delivery_alerts_pull','idx_delivery_alerts_pending']) {
    sq.exec('CREATE INDEX ' + name + ' ON delivery_alerts(to_home,acked,handle)');
    const before = objects(sq);
    assert.throws(() => install(sq), /alert_index_conflict/);
    assert.deepEqual(objects(sq), before);
    sq.exec('DROP INDEX ' + name);
  }
  // The previous optional SQL used a line break before ON.
  sq.exec('CREATE INDEX idx_delivery_alerts_pending\n  ON delivery_alerts(to_home, handle) WHERE acked IS 0');
  const before = objects(sq);
  install(sq);
  assert.deepEqual(objects(sq), before);
});

test('old and new readers can alternate after setup even if the index stays installed', async (t) => {
  for (const analyze of [false,true]) {
    const sq = new DatabaseSync(':memory:');
    t.after(() => sq.close());
    sq.exec(legacyTable);
    const add = sq.prepare("INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at) VALUES(?,'ann',?,'unacked_slow',100)");
    for (let i=0;i<61;i++) add.run('m'+i,i%3 ? 'h1' : null);
    install(sq);
    if (analyze) sq.exec('ANALYZE');
    const delivered = [];
    for (const old of [false,true,false,true]) {
      if (old) {
        const page = sq.prepare(oldQuery).all('h1','ann');
        for (const {id} of page) {
          sq.prepare('UPDATE delivery_alerts SET acked=1 WHERE id=?').run(id);
          delivered.push(id);
        }
      } else delivered.push(...(await pullDeliveryAlerts(d1(sq),'ann','h1')).map(r=>r.id));
    }
    assert.deepEqual(delivered, Array.from({length:61},(_,i)=>'m'+i));
  }
});

test('unsupported table layouts cannot bypass the key bound', (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec(legacyTable + ' WITHOUT ROWID');
  sq.exec("INSERT INTO delivery_alerts(id,handle,kind,created_at) VALUES(hex(zeroblob(50000)),'ann','slow',100)");
  const original = objects(sq);
  assert.throws(() => install(sq), /rowid/i);
  assert.deepEqual(objects(sq), original);
  sq.exec('DROP TABLE delivery_alerts');
  sq.exec(legacyTable.replace('handle TEXT NOT NULL', 'handle TEXT'));
  sq.exec("INSERT INTO delivery_alerts(id,handle,to_home,kind,created_at) VALUES('a',NULL,hex(zeroblob(50000)),'slow',100)");
  const nullable = objects(sq);
  assert.throws(() => install(sq), /alert_index_exceeds/);
  assert.deepEqual(objects(sq), nullable);
});
