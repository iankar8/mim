import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recentSelfTests} from '../home/support-errors.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mim-selftest-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return join(dir, 'selftest.jsonl');
}

// Baseline startup expression. Selection precedes JSON parsing.
function original(file) {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-500)
    .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

test('self-test startup tolerates missing, empty and incomplete history', t => {
  const file = fixture(t);
  assert.deepEqual(recentSelfTests(file), []);
  for (const input of ['', '\n', 'false\nnull\n0\n{"ok":', '{"ok":true}\r\n\n{"ok":false}']) {
    writeFileSync(file, input);
    assert.deepEqual(recentSelfTests(file), original(file));
  }
});

test('only empty lines are skipped before selecting the last 500 records', t => {
  const file = fixture(t);
  const rows = Array.from({length: 6000}, (_, at) => JSON.stringify({at, agent:'test', ok:true}));
  writeFileSync(file, rows.join('\n\n') + '\n\t\nnull\n\n{"at":');
  const out = recentSelfTests(file);
  assert.deepEqual(out, original(file));
  assert.equal(out.length, 497);
  assert.equal(out[0].at, 5503);
});

test('a record can span a partial UTF-8 boundary and several read windows', t => {
  const file = fixture(t);
  const end = '"}\n' + '{}\n'.repeat(499);
  const record = '{"reason":"' + 'x'.repeat(200000) + '🧭' + 'y'.repeat(65536 - end.length - 2);
  writeFileSync(file, '{"old":true}\n' + record + end);
  assert.deepEqual(recentSelfTests(file), original(file));
  assert.ok(recentSelfTests(file)[0].reason.includes('🧭'));
});

// MIM_BENCH=1 node --expose-gc --test test/selftest-tail.test.mjs
if (process.env.MIM_BENCH === '1') test('startup self-test history CPU and heap', t => {
  const file = fixture(t);
  const median = xs => xs.sort((a,b) => a-b)[5];
  for (const checks of [500, 87600, 262800]) {
    const agents = ['codex', 'claude', 'grok', 'agy', 'opencode'];
    const log = Array.from({length: checks}, (_, i) => JSON.stringify({
      at: 1790000000000 - Math.floor((checks-i-1)/5)*1800000,
      agent: agents[i%5], from: agents[(i+1)%5], ok: true, ms: 47 + i%100, remote: false,
    })).join('\n') + '\n';
    writeFileSync(file, log);
    const expected = original(file);
    const arms = [original, recentSelfTests].map(fn => ({fn, cpu:[], heap:[]}));
    for (let i=0; i<12; i++) {
      for (const {fn, cpu, heap} of arms.reverse()) {
        global.gc?.();
        const before = process.memoryUsage().heapUsed, start = process.cpuUsage();
        const out = fn(file);
        const {user, system} = process.cpuUsage(start);
        if (i) {
          cpu.push((user + system) / 1000);
          heap.push(process.memoryUsage().heapUsed - before);
        }
        assert.deepEqual(out, expected);
      }
    }
    for (const {fn, cpu, heap} of arms) t.diagnostic(JSON.stringify({
      checks, loader: fn.name, medianCpuMs: median(cpu), medianHeapGrowthBytes: median(heap),
    }));
  }
});
