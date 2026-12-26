import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {recentReportEvents} from '../home/support-errors.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mim-report-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return join(dir, 'events.jsonl');
}

test('missing, empty, whitespace and malformed event logs yield empty reports', async t => {
  const file = await fixture(t);
  assert.deepEqual(await recentReportEvents(file), []);
  for (const data of ['', ' \t\r\n', 'null\nbroken\n{"unfinished":']) {
    await writeFile(file, data);
    assert.deepEqual(await recentReportEvents(file), []);
  }
});

test('count 60 raw lines before skipping malformed records, truncate errors and omit private fields', async t => {
  const file = await fixture(t);
  const old = '{"t":"excluded"}\n'.repeat(2000);
  const first = JSON.stringify({t:1, outcome:'sent', to:'peer', error:'x'.repeat(140), text:'secret', path:'private'});
  const last = JSON.stringify({t:2, to:'peer', outcome:'ok', error:''});
  await writeFile(file, old + first + '\r\n' + '\n'.repeat(57) + 'broken\n' + last + ' \t\r\n'.repeat(5000));
  assert.deepEqual(await recentReportEvents(file), [
    {t:1, outcome:'sent', to:'peer', error:'x'.repeat(120)},
    {t:2, outcome:'ok', to:'peer', error:undefined},
  ]);
});

test('reassemble long records and a split UTF-8 character without a final newline', async t => {
  const file = await fixture(t);
  const tail = '","extra":"' + 'x'.repeat(16384 - 2 - Buffer.byteLength('","extra":""}')) + '"}';
  const final = '{"error":"🧭' + tail; // first 16 KiB read begins mid-emoji
  await writeFile(file, '{"t":1,"extra":"' + 'y'.repeat(150000) + '"}\n' + final);
  assert.deepEqual(await recentReportEvents(file), [
    {t:1, outcome:undefined, to:undefined, error:undefined},
    {t:undefined, outcome:undefined, to:undefined, error:'🧭'},
  ]);
});

// Optional local comparison of the original full-file report parser and the new reader.
if (process.env.MIM_BENCH === '1') test('report snapshot CPU and elapsed time', async t => {
  const file = await fixture(t);
  const full = async () => (await readFile(file, 'utf8')).trim().split('\n').slice(-60).map(line => {
    const e = JSON.parse(line);
    return {t:e.t, outcome:e.outcome, to:e.to, error:e.error ? String(e.error).slice(0, 120) : undefined};
  });
  for (const n of [100, 100000]) {
    const lines = Array.from({length:n}, (_, i) => JSON.stringify({
      t:'2026-01-01T00:00:00.000Z', to:'agent', outcome:'received', id:'m'+i,
      from:'test', error:'some test data '+i+' — '+'é'.repeat(12),
    })).join('\n') + '\n';
    await writeFile(file, lines);
    const expected = await full();
    const bench = [full, () => recentReportEvents(file)];
    const medians = {cpuMs:[[], []], elapsedMs:[[], []]};
    for (let i = 0; i <= 7; ++i) {
      for (const arm of i % 2 ? [0, 1] : [1, 0]) {
        const start = performance.now(), cpu = process.cpuUsage();
        const result = await bench[arm]();
        const {user, system} = process.cpuUsage(cpu);
        if (i) {
          medians.elapsedMs[arm].push(performance.now() - start);
          medians.cpuMs[arm].push((user + system) / 1000);
        }
        assert.deepEqual(result, expected);
      }
    }
    for (const [metric, values] of Object.entries(medians)) {
      const [before, after] = values.map(xs => xs.sort((a, b) => a - b)[3]);
      t.diagnostic(JSON.stringify({n, metric, before, after}));
    }
  }
});
