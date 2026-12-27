import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recentSupportErrors} from '../home/support-errors.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mim-events-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return join(dir, 'events.jsonl');
}

test('missing, empty and malformed logs yield no diagnostics', t => {
  const file = fixture(t);
  assert.deepEqual(recentSupportErrors(file), []);
  for (const input of ['', ' \n\n', 'null\n{}\n{"outcome":"failed"']) {
    writeFileSync(file, input);
    assert.deepEqual(recentSupportErrors(file), []);
  }
});

test('count the last 400 raw lines before filtering and omit private fields', t => {
  const file = fixture(t);
  const old = '{"outcome":"old_error"}\n'.repeat(10000);
  const first = JSON.stringify({t:1, outcome:'skipped', agent:'peer', error_code:'a', code:'b',
    text:'private', error:'private', path:'/private'});
  // Include a split UTF-8 code point 128 KiB from EOF.
  const end = '"}\n' + '{}\n'.repeat(396) + '\n{"partial\n \t\n';
  const tail = '{"outcome":"ok","error_code":"🧭' + 'x'.repeat(131070 - Buffer.byteLength(end)) + end;
  writeFileSync(file, old + first + '\r\n' + tail);
  const result = recentSupportErrors(file);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], {at:1, outcome:'skipped', code:'a', agent:'peer'});
  assert.equal(result[1].code, JSON.parse(tail.split('\n')[0]).error_code);
});

test('return only the latest eight errors in order even across large records', t => {
  const file = fixture(t);
  const records = Array.from({length:12}, (_, t) =>
    JSON.stringify({t, outcome:'failed', code:'fallback', text:'x'.repeat(40000)}));
  writeFileSync(file, records.join('\n') + '\n'.repeat(800));
  assert.deepEqual(recentSupportErrors(file), records.slice(-8).map((_, i) =>
    ({at:i+4, outcome:'failed', code:'fallback', agent:undefined})));
});
