// HID idle probe: narrow ioreg query, short memo, shared in-flight call, sticky fallback to the full registry walk.
// ioreg is stubbed via a PATH shim (createIdleReader({bin:'ioreg'})); the default export is checked with execFile patched pre-import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const darwin = process.platform === 'darwin';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'aim-ioreg-'));
const LOG = path.join(tmp, 'calls.log');
// Shapes copied from real output: full walk nests the property under tree art, -r -d 1 prints it at the root.
const FULL_OUT = '+-o Root  <class IORegistryEntry>\n  | +-o IOHIDSystem  <class IOHIDSystem>\n    | | |   "HIDIdleTime" = 123456789012\n';
const NARROW_OUT = '+-o IOHIDSystem  <class IOHIDSystem>\n    {\n      "HIDIdleTime" = 123456789012\n    }\n';
writeFileSync(path.join(tmp, 'ioreg'), `#!/bin/sh
echo "$*" >> "${LOG}"
sleep 0.2
case "$IOREG_MODE:$*" in
  fail:*) exit 1;;
  narrow-miss:-r*) printf '+-o IOHIDSystem  <class IOHIDSystem>\\n';;
  *-r*) printf '%s' '${NARROW_OUT}';;
  *) printf '%s' '${FULL_OUT}';;
esac
`);
chmodSync(path.join(tmp, 'ioreg'), 0o755);
const ORIG_PATH = process.env.PATH;
process.env.PATH = `${tmp}:${ORIG_PATH}`;
test.after(() => { process.env.PATH = ORIG_PATH; delete process.env.IOREG_MODE; rmSync(tmp, { recursive: true, force: true }); });
const calls = () => existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : [];
const reset = (mode = 'ok') => { rmSync(LOG, { force: true }); process.env.IOREG_MODE = mode; };

// Patch execFile (live ESM binding; other binaries pass through) so the default (absolute /usr/sbin/ioreg) export can be observed.
const cp = createRequire(import.meta.url)('node:child_process');
const realExecFile = cp.execFile, seen = [];
cp.execFile = function (file, args, ...rest) {
  if (file === '/usr/sbin/ioreg') { seen.push(args); const cb = rest.find(f => typeof f === 'function'); setTimeout(() => cb(null, args.includes('-r') ? NARROW_OUT : FULL_OUT), 50); return; }
  return realExecFile.call(this, file, args, ...rest);
};
syncBuiltinESMExports();
const { createIdleReader, getSystemIdleSecondsAsync } = await import('../home/update.mjs');

test('default getSystemIdleSecondsAsync: 10 concurrent callers share one narrow ioreg spawn', { skip: !darwin }, async () => {
  const vals = await Promise.all(Array.from({ length: 10 }, () => getSystemIdleSecondsAsync()));
  assert.deepEqual(vals, Array(10).fill(123));
  assert.deepEqual(seen, [['-r', '-c', 'IOHIDSystem', '-d', '1']]);
});

test('PATH shim: concurrent burst = 1 spawn; memo serves within TTL; one fresh spawn after TTL', async () => {
  reset(); let t = 1000;
  const idle = createIdleReader({ bin: 'ioreg', ttlMs: 2000, now: () => t, platform: 'darwin' });
  const vals = await Promise.all(Array.from({ length: 10 }, () => idle()));
  assert.deepEqual(vals, Array(10).fill(123));
  assert.deepEqual(calls(), ['-r -c IOHIDSystem -d 1']);
  t += 1999; assert.equal(await idle(), 123); assert.equal(calls().length, 1);
  t += 1; assert.equal(await idle(), 123); assert.deepEqual(calls(), ['-r -c IOHIDSystem -d 1', '-r -c IOHIDSystem -d 1']);
  t -= 60000; assert.equal(await idle(), 123); assert.equal(calls().length, 3, 'backward clock jump must not pin the memo');
});

test('PATH shim: memo age counts from spawn start, so a slow probe is never served past the TTL', async () => {
  reset(); let t = 0;
  const idle = createIdleReader({ bin: 'ioreg', ttlMs: 2000, now: () => t, platform: 'darwin' });
  const p = idle(); t = 1500; assert.equal(await p, 123);
  t = 2000; assert.equal(await idle(), 123);
  assert.equal(calls().length, 2);
});

test('PATH shim: narrow output without HIDIdleTime falls back to the full walk once, then sticks to it', async () => {
  reset('narrow-miss'); let t = 0;
  const idle = createIdleReader({ bin: 'ioreg', ttlMs: 2000, now: () => t, platform: 'darwin' });
  assert.equal(await idle(), 123);
  assert.deepEqual(calls(), ['-r -c IOHIDSystem -d 1', '-c IOHIDSystem']);
  t += 5000; assert.equal(await idle(), 123);
  assert.deepEqual(calls(), ['-r -c IOHIDSystem -d 1', '-c IOHIDSystem', '-c IOHIDSystem']);
});

test('PATH shim: ioreg failure yields null, is memoized only for the TTL, does not stick to the full walk, and retries after TTL', async () => {
  reset('fail'); let t = 0;
  const idle = createIdleReader({ bin: 'ioreg', ttlMs: 2000, now: () => t, platform: 'darwin' });
  assert.equal(await idle(), null);
  assert.deepEqual(calls(), ['-r -c IOHIDSystem -d 1', '-c IOHIDSystem']);
  t += 1000; assert.equal(await idle(), null); assert.equal(calls().length, 2, 'a broken ioreg is not re-spawned on every call');
  process.env.IOREG_MODE = 'ok'; t += 2000;
  assert.equal(await idle(), 123);
  assert.deepEqual(calls().slice(2), ['-r -c IOHIDSystem -d 1']);
});

test('non-darwin returns null without spawning', async () => {
  reset();
  assert.equal(await createIdleReader({ bin: 'ioreg', platform: 'linux' })(), null);
  assert.equal(calls().length, 0);
});

test('real ioreg on this Mac: narrow output contains HIDIdleTime and parses like the full walk', { skip: !darwin }, () => {
  const re = /"HIDIdleTime"\s*=\s*(\d+)/;
  const full = execFileSync('/usr/sbin/ioreg', ['-c', 'IOHIDSystem'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const narrow = execFileSync('/usr/sbin/ioreg', ['-r', '-c', 'IOHIDSystem', '-d', '1'], { encoding: 'utf8' });
  const a = re.exec(full), b = re.exec(narrow);
  assert.ok(a && b, 'both outputs carry HIDIdleTime');
  assert.ok(narrow.length < full.length);
  assert.ok(Math.floor(+b[1] / 1e9) <= Math.floor(+a[1] / 1e9) + 1, 'narrow (read second) is never ahead of the full read by more than 1 s');
});
