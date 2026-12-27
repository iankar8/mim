import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Load just the classifier. Importing the daemon would start a live home.
const source = readFileSync(new URL('../home/daemon.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function isRequest(');
const end = source.indexOf('const NEEDS_S=', start);
assert.ok(start > 0 && end > start);
const isRequest = runInNewContext(source.slice(start, end) + '\nisRequest');

test('requests keep sentence boundaries, mentions and FYI exceptions across blank rows', () => {
  const requests = [
    'Report.\r\n \n\t@_team7:  REVIEW totals', 'Report!\u00a0@a,\nHow it works',
    'Résumé\r\n@team, check totals', 'Résumé!\u2029\u2029@team: Who replied',
    'Report\n\n\uFEFF@a what changed', 'Report.\r\u2028check this',
    'FYI. How it works\n\nCheck totals', 'Done. Can you help', 'FYI?',
    'Report\n\nSummarise this', 'Report\nReview-now', 'Report\nChecké',
  ];
  const notes = [
    '', 'Report\rCheck totals', 'Report\u2028How it works', 'Report\n\nEnd',
    'Résumé\u2029Check totals', 'Report.\u0085Check totals', 'Report\n@équipe check',
    'FYI.\n\n@a: How it works', 'Shipped!\n\nWhat changed', 'Report! @a; check',
    'Report\n@a:check', 'Report\nReviewing', 'Report\nCheck_1', 'Report\nChek',
  ];
  for (const text of requests) assert.equal(isRequest(text), true, JSON.stringify(text));
  for (const text of notes) assert.equal(isRequest(text), false, JSON.stringify(text));
});

test('a long run of blank rows stays cheap for notes and commands', () => {
  const prefix = 'Report\n' + '\n'.repeat(7500);
  const before = process.cpuUsage();
  for (let i = 0; i < 8; i++) {
    assert.equal(isRequest(prefix + 'End'), false);
    assert.equal(isRequest(prefix + 'Check totals'), true);
  }
  const {user, system} = process.cpuUsage(before);
  const ms = (user + system) / 1000;
  assert.ok(ms < 250, 'Classifying 16 messages used ' + ms.toFixed(1) + ' ms of CPU');
});
