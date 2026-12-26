// node bench/wake.mjs (Node 22.13+). Add --analyze to collect SQLite statistics first.
// Timings cover local SQLite and JS only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';

const read = name => readFileSync(new URL('../relay/' + name, import.meta.url), 'utf8');
export const schema = read('schema.sql');
export const worker = read('worker.js');
export const now = 1750000000;

// Run the worker's actual sweep without its release-only generated imports.
export function sweep(db, fetch) {
  const start = worker.indexOf('const WAKE_GAP=');
  const end = worker.indexOf('async function sweep(', start);
  assert.ok(start >= 0 && end > start);
  const run = runInNewContext(worker.slice(start, end) + '\nwakeSweep', {
    now: () => now, fetch, AbortSignal, openWakeKey: () => '',
  });
  let pending;
  const DB = {
    prepare(sql) {
      const query = db.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        all() {
          const results = query.all(...args);
          if (sql.includes('FROM messages')) pending += results.length;
          return { results };
        },
        first: () => query.get(...args),
        run: () => query.run(...args),
      };
    },
  };
  return async () => {
    pending = 0;
    const alerts = await run({ DB }, now);
    return { alerts: Array.from(alerts), pending };
  };
}

function fixture(homes, registrations, rows, indexed) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  if (!indexed) db.exec('DROP INDEX idx_messages_wake');
  db.exec('BEGIN');
  const home = db.prepare('INSERT INTO homes(home_id, handle, cert, created_at) VALUES(?,?,?,?)');
  const wake = db.prepare("INSERT INTO wakes VALUES(?,'grok','hook://local','',0)");
  const msg = db.prepare("INSERT INTO messages VALUES(?,?,?,?, 'grok',?,?,?,?,?,NULL)");
  for (let i = 0; i < homes; i++) {
    home.run('h' + i, 'u' + i, 'C'.repeat(350), now - 100000);
    if (i < registrations) wake.run('u' + i);
  }
  let seed = 12, pending = 0;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < rows; i++) {
    const id = random() < 0.25 ? 0 : Math.floor(random() * homes);
    const age = Math.floor(86400 * (rows - i - 1) / rows);
    const ack = +(age > 1500 || random() < 0.5);
    if (!ack && id < registrations) pending++;
    const handle = 'u' + id, dest = 'h' + id;
    msg.run('m_' + i + ':' + dest, handle, dest, handle, dest, ack ? '' : 'X'.repeat(512), now - age, now + 86400 - age, ack);
  }
  db.exec('COMMIT');
  if (process.argv.includes('--analyze')) db.exec('ANALYZE');
  return { db, pending, run: sweep(db) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(process.version, process.versions.sqlite, process.arch, { analyze: process.argv.includes('--analyze') });
  for (const size of [[100, 10, 1000], [5000, 100, 100000]]) {
    const arms = [fixture(...size, false), fixture(...size, true)];
    assert.equal(arms[0].pending, arms[1].pending);
    const wallMs = [[], []], cpuMs = [[], []];
    for (let i = 0; i <= 7; i++) {
      for (const k of i % 2 ? [1, 0] : [0, 1]) {
        const usage = process.cpuUsage(), start = performance.now();
        const { alerts, pending } = await arms[k].run();
        if (i) {
          wallMs[k].push(performance.now() - start);
          const { user, system } = process.cpuUsage(usage);
          cpuMs[k].push((user + system) / 1000);
        }
        assert.equal(alerts.length, 0);
        assert.equal(pending, arms[k].pending);
      }
    }
    for (const [metric, timings] of Object.entries({ wallMs, cpuMs })) {
      const [before, after] = timings.map(times => times.toSorted((a, b) => a - b)[3]);
      console.log(JSON.stringify({ size, pending: arms[0].pending, metric, timings, before, after, speedup: before / after }));
    }
    for (const arm of arms) arm.db.close();
  }
}
