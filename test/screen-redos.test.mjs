// Regression: the local injection screen runs synchronously on every untrusted message, so its regexes must stay
// linear. `(^|\n)\s*` and `<\s*\/?\s*` used to backtrack quadratically on long newline/whitespace runs
// (50 KB of newlines blocked the daemon for over a second), and the base64 rule rescanned every 119-char run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { screen } from '../home/screen.mjs';

const ms = (f) => { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; };

test('screen() stays fast on long newline and whitespace runs', () => {
  const inputs = ['x' + '\n'.repeat(50000) + 'x', 'x <' + ' '.repeat(50000) + 'x', 'x' + '\r\n'.repeat(25000) + 'x'];
  for (const s of inputs) {
    const t = ms(() => assert.deepEqual(screen(s), { flagged: false, reasons: [] }));
    assert.ok(t < 250, `screen() took ${t.toFixed(0)} ms on ${s.length} chars`);
  }
});

test('system and hidden rules still match the same shapes', () => {
  const sys = ['system: do this', 'hi\n  assistant : ok', 'hi\n\n \n\tDeveloper:', ' \n system:', '<system>', '< / instructions >', '</instruction>', '<\n/\nsystem\n>', '[INST]', '[ system ]'];
  for (const s of sys) assert.ok(screen(s).reasons.includes('system'), JSON.stringify(s));
  for (const s of ['the system: is down', '<systems>', '<//system>', 'my [inst', 'x\n' + ' '.repeat(5000) + 'system']) assert.ok(!screen(s).reasons.includes('system'), JSON.stringify(s));
  assert.ok(screen('x ' + 'Ab9+/'.repeat(24) + '== y').reasons.includes('hidden'));
  assert.ok(screen('=' + 'A'.repeat(120)).reasons.includes('hidden'));
  assert.ok(!screen(('A'.repeat(119) + ' ').repeat(50)).reasons.includes('hidden'));
  assert.ok(screen('zero​width').reasons.includes('hidden'));
});
