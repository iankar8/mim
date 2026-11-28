// Auto-update trust, quiet background staging, and non-disruptive apply scheduling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { verifyManifest, shouldAutoApply, stageUpdate, getPendingUpdate, applyStagedUpdate } from '../home/update.mjs';

const signed = JSON.parse(execFileSync('node', ['scripts/sign-manifest.mjs', '209901010000', 'abc123', 'test']).toString());

test('accepts a manifest signed with the release key', () => assert.ok(verifyManifest(signed)));
test('rejects a tampered checksum', () => assert.ok(!verifyManifest({ ...signed, sha256: 'evil' })));
test('rejects an unsigned manifest', () => { const { sig, ...m } = signed; assert.ok(!verifyManifest(m)); });

test('shouldAutoApply never interrupts active daytime use; applies when closed, overnight idle, or after 24h idle fallback', () => {
  const pending = { version: '209901010000', staged_at: Date.parse('2026-11-26T14:00:00') };

  // Never applies while agents are actively working
  assert.equal(shouldAutoApply({ pending, appRunning: false, busy: true }).apply, false);
  assert.equal(shouldAutoApply({ pending, now: new Date(2026, 10, 27, 3, 0), appRunning: true, idleSeconds: 3600, busy: true }).apply, false);

  // Applies quietly without relaunch when AIM.app is closed
  const closed = shouldAutoApply({ pending, appRunning: false, idleSeconds: 5, busy: false });
  assert.equal(closed.apply, true);
  assert.equal(closed.reason, 'app_closed');
  assert.equal(closed.relaunch, false);

  // Defers during daytime while AIM.app is running
  const daytime = shouldAutoApply({ pending, now: new Date(2026, 10, 26, 15, 0), appRunning: true, idleSeconds: 1200, busy: false });
  assert.equal(daytime.apply, false);
  assert.equal(daytime.reason, 'deferred_until_quit_or_night');

  // Defers even at 3 AM if user is actively typing
  const lateActive = shouldAutoApply({ pending, now: new Date(2026, 10, 27, 3, 0), appRunning: true, idleSeconds: 30, busy: false });
  assert.equal(lateActive.apply, false);

  // Applies overnight (2-5 AM) when idle >= 10 min, relaunching silently in background
  const overnight = shouldAutoApply({ pending, now: new Date(2026, 10, 27, 3, 15), appRunning: true, idleSeconds: 900, busy: false });
  assert.equal(overnight.apply, true);
  assert.equal(overnight.reason, 'overnight_idle');
  assert.equal(overnight.relaunch, true);
  assert.equal(overnight.background, true);

  // Sleep-through fallback: staged >= 24h and idle >= 30 min during day
  const stale = { version: '209901010000', staged_at: new Date(2026, 10, 25, 10, 0).getTime() };
  const fallback = shouldAutoApply({ pending: stale, now: new Date(2026, 10, 26, 13, 0), appRunning: true, idleSeconds: 2000, busy: false });
  assert.equal(fallback.apply, true);
  assert.equal(fallback.reason, 'idle_fallback');
});

test('two-phase stageUpdate does not disturb running files until applyStagedUpdate runs', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aimupd-'));
  try {
    const appDir = path.join(root, 'app');
    const targetApp = path.join(root, 'AIM.app');
    const pkgSrc = path.join(root, 'pkgsrc');
    const tgzPath = path.join(root, 'aim2-mac.tgz');

    mkdirSync(path.join(appDir, 'ui'), { recursive: true });
    writeFileSync(path.join(appDir, 'aim2-home.mjs'), '// old daemon');
    writeFileSync(path.join(appDir, 'ui', 'index.html'), 'old-ui');
    writeFileSync(path.join(appDir, 'version'), '202611260000');

    mkdirSync(path.join(targetApp, 'Contents'), { recursive: true });
    writeFileSync(path.join(targetApp, 'Contents', 'marker.txt'), 'old-app');

    mkdirSync(path.join(pkgSrc, 'ui'), { recursive: true });
    mkdirSync(path.join(pkgSrc, 'AIM.app', 'Contents'), { recursive: true });
    writeFileSync(path.join(pkgSrc, 'aim2-home.mjs'), '// new daemon');
    writeFileSync(path.join(pkgSrc, 'ui', 'index.html'), 'new-ui');
    writeFileSync(path.join(pkgSrc, 'AIM.app', 'Contents', 'marker.txt'), 'new-app');
    execFileSync('tar', ['-czf', tgzPath, '-C', pkgSrc, '.']);

    const tgzBuf = readFileSync(tgzPath);
    const sha = createHash('sha256').update(tgzBuf).digest('hex');
    const manifest = JSON.parse(execFileSync('node', ['scripts/sign-manifest.mjs', '209901010000', sha, 'quiet update']).toString());

    const mockFetch = async (url) => {
      if (url.endsWith('/dl/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      if (url.endsWith('/dl/aim2-mac.tgz')) return new Response(tgzBuf, { status: 200 });
      return new Response('not found', { status: 404 });
    };

    const events = [];
    const s1 = await stageUpdate({
      relay: 'https://relay.test',
      appDir,
      fetchImpl: mockFetch,
      currentVersion: '202611260000',
      log: e => events.push(e),
    });
    assert.equal(s1.staged, '209901010000');
    assert.equal(getPendingUpdate(appDir, { currentVersion: '202611260000' })?.version, '209901010000');
    // Running files must be untouched after staging!
    assert.equal(readFileSync(path.join(appDir, 'aim2-home.mjs'), 'utf8'), '// old daemon');
    assert.equal(readFileSync(path.join(targetApp, 'Contents', 'marker.txt'), 'utf8'), 'old-app');

    // Second stage call is a no-op (does not re-download)
    const s2 = await stageUpdate({ relay: 'https://relay.test', appDir, fetchImpl: mockFetch, currentVersion: '202611260000' });
    assert.equal(s2.already, true);

    // Apply swaps files atomically and clears staged/
    const applied = applyStagedUpdate({
      appDir,
      targetPath: targetApp,
      relaunch: false,
      exitAfter: false,
      currentVersion: '202611260000',
      reason: 'app_quit',
      log: e => events.push(e),
    });
    assert.equal(applied.updated, '209901010000');
    assert.equal(readFileSync(path.join(appDir, 'aim2-home.mjs'), 'utf8'), '// new daemon');
    assert.equal(readFileSync(path.join(appDir, 'ui', 'index.html'), 'utf8'), 'new-ui');
    assert.equal(readFileSync(path.join(targetApp, 'Contents', 'marker.txt'), 'utf8'), 'new-app');
    assert.equal(readFileSync(path.join(appDir, 'version'), 'utf8'), '209901010000');
    assert.equal(existsSync(path.join(appDir, 'staged')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
