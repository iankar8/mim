// The per-minute cleanup() legacy envelope wipe must read only rows it changes, with identical cleanup effects.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import * as cloudHelpers from '../relay/cloud.mjs';
import { installEnvelopeIndex } from '../relay/install-envelope-index.mjs';
const { ensureDeliveryAlertsTable, formatAlertMessage, findAckedCopy } = cloudHelpers;

const read = (name) => readFileSync(new URL('../relay/' + name, import.meta.url), 'utf8');
const schema = read('schema.sql'), worker = read('worker.js'), cloud = read('cloud.mjs');
const statements = installEnvelopeIndex({ prepare: sql => sql, batch: parts => parts });
const migration = statements.join(';\n') + ';';
const index = migration.match(/CREATE INDEX IF NOT EXISTS idx_messages_unwiped [^;]+;/)?.[0];
const WIPE = "UPDATE messages SET envelope=? WHERE acked=1 AND envelope<>''";
const T = 1750000000;

// Every literal SQL statement on messages in the relay, so plans can be compared with and without the index.
const messageSql = [...(worker + cloud).matchAll(/prepare\(\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g)]
  .map((m) => (m[1] ?? m[2] ?? m[3]).replace(/\s+/g, ' ')).filter((sql) => /\bmessages\b/.test(sql) && !sql.includes('${'));

// Run the worker's real cleanup() against node:sqlite through a minimal D1 shim.
function cleanupFor(sq, log) {
  const start = worker.indexOf('async function wakeAlertedHomes('), end = worker.indexOf('async function sha(', start);
  assert.ok(start >= 0 && end > start);
  const cleanup = runInNewContext(worker.slice(start, end) + '\ncleanup', {
    now: () => T, findAckedCopy, ensureDeliveryAlertsTable, formatAlertMessage, sealWakeKey: async (e, k) => 'v1:' + k,
    wakeAgent: async (...a) => { log.push(['wake', ...a.slice(1, 4)]); return 200; },
  });
  const DB = {
    prepare(sql) {
      let args = [];
      const exec = async (kind) => {
        const q = sq.prepare(sql);
        if (kind === 'run') { const r = q.run(...args); log.push([sql, args, Number(r.changes)]); return { meta: { changes: Number(r.changes) } }; }
        const rows = q.all(...args); return kind === 'first' ? rows[0] ?? null : { results: rows };
      };
      return { bind(...v) { args = v; return this; }, first: () => exec('first'), all: () => exec('all'), run: () => exec('run') };
    },
  };
  return () => cleanup({ DB, BLOBS: { delete: async () => {} }, WAKE_KEY_SECRET: 'x' }, T);
}

// legacy: every n-th row is an acked copy that still carries ciphertext (rows acked before ack-time wiping).
function fixture(steps, legacy) {
  const sq = new DatabaseSync(':memory:');
  sq.exec(schema);
  const msg = sq.prepare('INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const cipher = JSON.stringify({ ct: 'c'.repeat(64) });
  sq.exec("INSERT INTO homes(home_id,handle,cert,created_at) VALUES('h_a','ian','{\"payload\":{\"agents\":[\"codex\"]}}',0)");
  sq.exec("INSERT INTO wakes VALUES('ian','codex','https://example.invalid','legacy-plain',0)");
  for (let i = 0; i < 600; i++) {
    // 0-2 acked, 3 live unacked, 4 expired unacked, 5 fanout copy (acked on some homes). Some acked rows are over a day old.
    const kind = i % 6, c = i % 7 === 0 ? T - 90000 : T - (i * 293) % 80000;
    const id = (kind === 5 ? 'm_fan' + Math.floor(i / 12) : (i % 25 === 0 ? 'cc_m_' : 'm_') + i) + ':h_' + (i % 4);
    const acked = kind <= 2 || (kind === 5 && Math.floor(i / 6) % 2) ? 1 : 0;
    msg.run(id, 'ian', 'h_a', 'ian', 'codex', 'h_' + (i % 4), acked && (!legacy || i % legacy) ? '' : cipher, c, kind === 4 ? T - 5 : T + 3600, acked);
  }
  for (let i = 0; i < 50; i++) sq.prepare('INSERT INTO rate VALUES(?,?,?)').run('u' + (i % 3), 'send', T - i * 7200);
  for (const step of steps) sq.exec(step);
  return sq;
}
const states = {
  'no stats': [[], [index]],
  'migration without prior stats': [[], [migration]],
  'migration after ANALYZE': [['ANALYZE'], ['ANALYZE', migration]],
  'index then ANALYZE': [['ANALYZE'], [index, 'ANALYZE']],
};

const dump = (sq) => Object.fromEntries(['messages', 'delivery_alerts', 'rate', 'wakes', 'chan_msgs', 'wake_log']
  .map((t) => [t, sq.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
const plan = (sq, sql) => sq.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');
const unwiped = (sq) => sq.prepare("SELECT count(*) n FROM messages WHERE acked=1 AND envelope<>''").get().n;

test('fresh schema and repeated cleanup leave the index to optional setup, including after rollback', async (t) => {
  const sq = fixture([], 3);
  t.after(() => sq.close());
  const installed = () => sq.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_messages_unwiped'").get();
  assert.equal(installed(), undefined);
  const before = plan(sq, WIPE);
  const run = cleanupFor(sq, []);
  assert.ok(unwiped(sq) > 50);
  await run();
  await run();
  assert.equal(unwiped(sq), 0);
  assert.equal(installed(), undefined);

  sq.exec('BEGIN;\n' + migration + '\nCOMMIT;');
  assert.ok(installed());
  assert.match(plan(sq, WIPE), /SEARCH messages USING INDEX idx_messages_unwiped/);
  const addLegacy = () => sq.exec("UPDATE messages SET envelope='legacy-cipher' WHERE rowid=(SELECT rowid FROM messages WHERE acked=1 LIMIT 1)");
  addLegacy();
  assert.equal(unwiped(sq), 1);
  await run();
  assert.equal(unwiped(sq), 0);

  sq.exec('DROP INDEX idx_messages_unwiped');
  addLegacy();
  assert.equal(unwiped(sq), 1);
  await cleanupFor(sq, [])(); // A cold Worker must leave the index dropped.
  assert.equal(unwiped(sq), 0);
  assert.equal(installed(), undefined);
  assert.equal(plan(sq, WIPE), before);
});

test('the legacy envelope wipe searches a near-empty partial index instead of scanning messages', () => {
  assert.ok(index, 'the optional installer defines idx_messages_unwiped');
  assert.ok(worker.includes(`db.prepare("${WIPE}").bind('')`), 'cleanup() issues the wipe with a literal predicate');
  for (const [, [, steps]] of Object.entries(states)) {
    const sq = fixture(steps, 200);
    assert.match(plan(sq, WIPE), /SEARCH messages USING INDEX idx_messages_unwiped/);
    sq.close();
  }
});

test('the index changes no other message plan in any deployment state and applies twice', () => {
  assert.ok(index);
  assert.ok(messageSql.includes(WIPE) && messageSql.length >= 15, `found ${messageSql.length} message statements`);
  for (const [name, [baseSteps, fixSteps]] of Object.entries(states)) {
    const before = fixture(baseSteps, 200), after = fixture([...fixSteps, fixSteps.includes(migration) ? migration : index], 200);
    for (const sql of messageSql) {
      if (sql === WIPE) continue;
      assert.equal(plan(after, sql), plan(before, sql), `${name}: ${sql}`);
    }
    before.close(); after.close();
  }
});

test('a failed upgrade can roll back, and rerunning the migration repairs a CREATE-only install', () => {
  // Model the transaction supplied by D1. Explicit transaction statements do not belong in the migration.
  assert.deepEqual(statements.slice(-2), [index.slice(0,-1), 'ANALYZE idx_messages_unwiped']);
  const otherPlans = (sq) => messageSql.filter((sql) => sql !== WIPE).map((sql) => plan(sq, sql));
  const stats = (sq) => sq.prepare("SELECT stat FROM sqlite_stat1 WHERE idx='idx_messages_unwiped'").get();
  for (const legacy of [0, 200, 3]) {
    const sq = fixture(['ANALYZE'], legacy);
    const original = otherPlans(sq), originalWipe = plan(sq, WIPE), n = unwiped(sq);
    sq.exec('BEGIN');
    sq.exec(index);
    sq.exec('ROLLBACK');
    assert.equal(plan(sq, WIPE), originalWipe);
    assert.deepEqual(otherPlans(sq), original);

    // A manual CREATE without statistics can change the plan of the alert copy lookup.
    sq.exec(index);
    assert.equal(stats(sq), undefined);
    for (let pass = 0; pass < 2; pass++) {
      sq.exec(migration);
      assert.equal(Number(stats(sq).stat.split(' ')[0]), n);
      assert.match(plan(sq, WIPE), /SEARCH messages USING INDEX idx_messages_unwiped/);
      assert.deepEqual(otherPlans(sq), original);
    }
    sq.exec('DROP INDEX idx_messages_unwiped');
    assert.equal(plan(sq, WIPE), originalWipe);
    assert.deepEqual(otherPlans(sq), original);
    assert.equal(unwiped(sq), n);
    sq.close();
  }
});

test('cleanup() makes identical changes with and without the index, including the legacy wipe', async () => {
  // Also covers stats taken before the index without the scoped ANALYZE, where SQLite may pick other plans.
  for (const [baseSteps, fixSteps] of [...Object.values(states), [['ANALYZE'], ['ANALYZE', index]]]) {
    const runs = [];
    for (const steps of [baseSteps, fixSteps]) {
      const sq = fixture(steps, 3), log = [];
      const run = cleanupFor(sq, log);
      assert.ok(unwiped(sq) > 50);
      await run();
      const first = { log: [...log], state: dump(sq) };
      assert.equal(unwiped(sq), 0, 'all acked ciphertext wiped');
      assert.ok(sq.prepare("SELECT count(*) n FROM messages WHERE acked=0 AND envelope<>''").get().n > 0, 'live copies keep ciphertext');
      // The ack paths leave nothing in the partial index; a later legacy row is still found and wiped.
      sq.prepare('INSERT OR IGNORE INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,0)')
        .run('m_new:h_1', 'ian', 'h_a', 'ian', 'codex', 'h_1', 'cipher', T, T + 600);
      sq.prepare('UPDATE messages SET acked=1,envelope=? WHERE id=? AND to_home=?').run('', 'm_new:h_1', 'h_1');
      if (steps.includes(index) || steps.includes(migration)) assert.equal(sq.prepare("SELECT count(*) n FROM messages INDEXED BY idx_messages_unwiped WHERE acked=1 AND envelope<>''").get().n, 0);
      sq.exec("UPDATE messages SET envelope='legacy-cipher' WHERE id='m_new:h_1'");
      log.length = 0;
      await run();
      assert.equal(unwiped(sq), 0);
      runs.push({ first, second: { log: [...log], state: dump(sq) } });
      assert.equal(sq.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      sq.close();
    }
    assert.deepEqual(runs[1], runs[0]);
    assert.ok(runs[0].first.log.find(([sql]) => sql === WIPE)[2] > 50, 'first sweep wiped legacy rows');
    assert.equal(runs[0].second.log.find(([sql]) => sql === WIPE)[2], 1);
  }
});

function install(sq, stopAfter) {
  let calls = 0;
  installEnvelopeIndex({
    prepare: sql => sql,
    batch(parts) {
      assert.equal(++calls, 1);
      sq.exec('BEGIN IMMEDIATE');
      try {
        for (const [i,sql] of parts.entries()) {
          sq.exec(sql);
          if (i + 1 === stopAfter) throw new Error('interrupted');
        }
        sq.exec('COMMIT');
      } catch (error) {
        sq.exec('ROLLBACK');
        throw error;
      }
    },
  });
  assert.equal(calls, 1);
}

test('each interrupted batch leaves analyzed plans, data and schema intact', (t) => {
  const sq = fixture(['ANALYZE'], 3);
  t.after(() => sq.close());
  const state = () => ({
    ddl: sq.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),
    stats: sq.prepare('SELECT * FROM sqlite_stat1 ORDER BY tbl,idx').all(),
    plans: messageSql.map(sql => plan(sq, sql)),
    pending: unwiped(sq),
  });
  const before = state();
  for (let i=1;i<=statements.length;i++) {
    assert.throws(() => install(sq, i), /interrupted/);
    assert.deepEqual(state(), before);
  }
  sq.exec('CREATE INDEX idx_messages_unwiped ON messages(expires_at)');
  const conflict = state();
  assert.throws(() => install(sq), /wipe_index_conflict/);
  assert.deepEqual(state(), conflict);
  sq.exec('DROP INDEX idx_messages_unwiped');
  sq.exec(index);
  install(sq);
  assert.match(plan(sq,WIPE),/idx_messages_unwiped/);
  assert.equal(sq.prepare("SELECT count(*) n FROM sqlite_master WHERE name='_mim_wipe_index_guard'").get().n, 0);
});

test('cap total envelope bytes, including live copies, and count every row before CREATE or ANALYZE', async (t) => {
  const sq = fixture([], 200);
  t.after(() => sq.close());
  sq.exec("DELETE FROM messages");
  const add=sq.prepare("INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,'a','h','b','a','b',?,?,?,?)");
  const count=()=>sq.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('idx_messages_unwiped','_mim_wipe_index_guard')").get().n;
  add.run('live','é'.repeat(524288),T,T+10,0);
  for (let i=1;i<1024;i++) add.run('m'+i, '',T,T+10,1);
  sq.exec("UPDATE messages SET envelope='x' WHERE id='m1'");
  assert.throws(()=>install(sq),/wipe_index_exceeds/);
  assert.equal(count(),0);
  sq.exec("UPDATE messages SET envelope='' WHERE id='m1'");
  install(sq); // Exactly one MiB and 1,024 rows.
  assert.equal(count(),1);
  add.run('m1024','',T,T+10,1);
  assert.throws(()=>install(sq),/wipe_index_exceeds/); // also cap repeat ANALYZE
  assert.equal(count(),1);
  sq.exec("DROP INDEX idx_messages_unwiped; UPDATE messages SET envelope='legacy' WHERE id='m1'; UPDATE messages SET envelope='keep' WHERE id='live'");
  assert.throws(()=>install(sq),/wipe_index_exceeds/);
  assert.equal(count(),0);
  await cleanupFor(sq, [])();
  assert.equal(unwiped(sq),0);
  assert.equal(sq.prepare("SELECT envelope FROM messages WHERE id='live'").get().envelope,'keep');
  assert.equal(count(),0);
});

test('reject a WITHOUT ROWID table whose primary key would be copied to every index entry', (t) => {
  const sq = new DatabaseSync(':memory:');
  t.after(() => sq.close());
  sq.exec("CREATE TABLE messages(id TEXT PRIMARY KEY, acked INTEGER, envelope TEXT) WITHOUT ROWID");
  sq.exec("INSERT INTO messages VALUES(hex(zeroblob(50000)),1,'old')");
  assert.throws(() => install(sq), /rowid/i);
  assert.equal(sq.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('idx_messages_unwiped','_mim_wipe_index_guard')").get().n,0);
  assert.equal(unwiped(sq),1);
});
