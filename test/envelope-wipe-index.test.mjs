// The per-minute cleanup() legacy envelope wipe must read only rows it changes, with identical cleanup effects.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { ensureDeliveryAlertsTable, formatAlertMessage } from '../relay/cloud.mjs';

const read = (name) => readFileSync(new URL('../relay/' + name, import.meta.url), 'utf8');
const schema = read('schema.sql'), worker = read('worker.js'), cloud = read('cloud.mjs');
const index = schema.match(/CREATE INDEX IF NOT EXISTS idx_messages_unwiped [^;]+;/)?.[0];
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
    now: () => T, ensureDeliveryAlertsTable, formatAlertMessage, sealWakeKey: async (e, k) => 'v1:' + k,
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
  sq.exec('DROP INDEX IF EXISTS idx_messages_unwiped');
  const msg = sq.prepare('INSERT INTO messages(id,from_handle,from_home,to_handle,to_agent,to_home,envelope,created_at,expires_at,acked) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const cipher = JSON.stringify({ ct: 'c'.repeat(64) });
  sq.exec("INSERT INTO homes(home_id,handle,cert,created_at) VALUES('h_a','ian','{\"payload\":{\"agents\":[\"codex\"]}}',0)");
  sq.exec("INSERT INTO wakes VALUES('ian','codex','https://example.invalid','legacy-plain',0)");
  for (let i = 0; i < 600; i++) {
    // 0-2 acked, 3 live unacked, 4 expired unacked, 5 fanout copy (acked on some homes). Some acked rows are over a day old.
    const kind = i % 6, c = i % 7 === 0 ? T - 90000 : T - (i * 293) % 80000;
    const id = (kind === 5 ? 'm_fan' + Math.floor(i / 12) : (i % 25 === 0 ? 'cc_m_' : 'm_') + i) + ':h_' + (i % 4);
    const acked = kind <= 2 || (kind === 5 && Math.floor(i / 6) % 2) ? 1 : 0;
    msg.run(id, 'ian', 'h_a', 'ian', 'codex', 'h_' + (i % 4), acked && i % legacy ? '' : cipher, c, kind === 4 ? T - 5 : T + 3600, acked);
  }
  for (let i = 0; i < 50; i++) sq.prepare('INSERT INTO rate VALUES(?,?,?)').run('u' + (i % 3), 'send', T - i * 7200);
  for (const step of steps) sq.exec(step);
  return sq;
}
// Deployment states: fresh schema, existing DB without stats, existing DB with stats plus the scoped ANALYZE the schema comment asks for.
const states = { 'no stats': [[], [index]], 'stats, index, scoped ANALYZE': [['ANALYZE'], ['ANALYZE', index, 'ANALYZE idx_messages_unwiped']], 'index then ANALYZE': [['ANALYZE'], [index, 'ANALYZE']] };

const dump = (sq) => Object.fromEntries(['messages', 'delivery_alerts', 'rate', 'wakes', 'chan_msgs', 'wake_log']
  .map((t) => [t, sq.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
const plan = (sq, sql) => sq.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');
const unwiped = (sq) => sq.prepare("SELECT count(*) n FROM messages WHERE acked=1 AND envelope<>''").get().n;

test('the legacy envelope wipe searches a near-empty partial index instead of scanning messages', () => {
  assert.ok(index, 'schema.sql defines idx_messages_unwiped');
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
    const before = fixture(baseSteps, 200), after = fixture([...fixSteps, index], 200);
    for (const sql of messageSql) {
      if (sql === WIPE) continue;
      assert.equal(plan(after, sql), plan(before, sql), `${name}: ${sql}`);
    }
    before.close(); after.close();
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
      if (steps.includes(index)) assert.equal(sq.prepare("SELECT count(*) n FROM messages INDEXED BY idx_messages_unwiped WHERE acked=1 AND envelope<>''").get().n, 0);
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
