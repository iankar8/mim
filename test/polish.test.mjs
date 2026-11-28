// Regression tests for AIM 2 polish fixes:
// 1. Claude-only fallback in injection screening (no false flags when codex is absent) + fail-closed when both fail.
// 2. Relay JSON validation (400 on malformed JSON) and accurate task-claim conflict errors.
// 3. Installer flag validation & syntax check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';
import { parseScreenOutput, screenModel } from '../home/screen.mjs';
import { installAppBundle } from '../home/update.mjs';
import { tools } from '../home/tools.mjs';

test('parseScreenOutput handles raw JSON, Claude JSON envelope, and rejects malformed output', () => {
  assert.deepEqual(parseScreenOutput('{"injection":false}'), { flagged: false, reasons: [] });
  assert.deepEqual(parseScreenOutput('{"injection":true,"why":"asks for keys"}'), { flagged: true, reasons: ['model:asks for keys'] });
  assert.deepEqual(parseScreenOutput('{"result":"{\\"injection\\":false}","is_error":false}'), { flagged: false, reasons: [] });
  assert.deepEqual(parseScreenOutput('{"result":"{\\"injection\\":true,\\"why\\":\\"override\\"}","is_error":false}'), { flagged: true, reasons: ['model:override'] });
  assert.equal(parseScreenOutput('not json at all'), null);
});

test('screenModel falls back to tool-less claude when codex is unavailable, and fails closed if both fail', async () => {
  const prevPath = process.env.PATH;
  const bin = mkdtempSync(path.join(os.tmpdir(), 'aimscr-'));
  try {
    const claudeStub = path.join(bin, 'claude');
    writeFileSync(claudeStub, '#!/bin/sh\ncat >/dev/null\necho \'{"result":"{\\"injection\\":false}","is_error":false}\'\n');
    chmodSync(claudeStub, 0o755);
    process.env.PATH = bin;
    const ok = await screenModel('Want to grab lunch tomorrow?', { timeoutMs: 10000 });
    assert.equal(ok.flagged, false);

    // If claude also fails, screening must still fail closed.
    writeFileSync(claudeStub, '#!/bin/sh\nexit 1\n');
    chmodSync(claudeStub, 0o755);
    const closed = await screenModel('Want to grab lunch tomorrow?', { timeoutMs: 10000 });
    assert.equal(closed.flagged, true);
    assert.deepEqual(closed.reasons, ['model_unavailable_fail_closed']);
  } finally {
    process.env.PATH = prevPath;
    rmSync(bin, { recursive: true, force: true });
  }
});

test('relay returns 400 on malformed JSON and reports accurate task claim conflicts', async () => {
  const mf = new Miniflare(conv({
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake' },
    bindings: { TEST_SIGNIN: '1', TEST_OPEN_ALL: '1', SIGNUP_PER_HOUR: '1000' },
  }));
  try {
    const db = await mf.getD1Database('DB');
    for (const st of (await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8')).split(';').map(x => x.trim()).filter(Boolean)) {
      await db.prepare(st).run();
    }
    const f = (u, o) => mf.dispatchFetch(u, o);
    const relay = 'http://relay';
    await A.ready;

    // Malformed JSON should yield 400 instead of 500.
    const bad = await f(relay + '/v2/signup', { method: 'POST', body: '{not-json' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'Invalid JSON');

    // Task claim error specificity: wrong agent vs already claimed.
    const identity = A.newIdentity();
    const signup = await (await f(relay + '/v2/signup', { method: 'POST', body: JSON.stringify({ handle: 'polish_user', identity_key: identity.pub }) })).json();
    const home = new Home({ relay, fetchImpl: f });
    const code = await home.requestPairing('polish_user', ['codex', 'claude']);
    await Home.approve({ relay, accountToken: signup.account_token, identity, handle: 'polish_user', code, fetchImpl: f });
    await home.claim();

    await home.api('/v2/task/create', { id: 't_1234567890ab', to_agent: 'claude', creator_agent: 'codex' });
    await assert.rejects(home.api('/v2/task/claim', { id: 't_1234567890ab', agent: 'codex' }), /Assigned to claude/);
    await home.api('/v2/task/claim', { id: 't_1234567890ab', agent: 'claude' });
    await assert.rejects(home.api('/v2/task/claim', { id: 't_1234567890ab', agent: 'claude' }), /Already claimed/);
  } finally {
    await mf.dispose();
  }
});

test('install.sh passes shell syntax check and rejects missing option values cleanly', () => {
  const script = new URL('../relay/install.sh', import.meta.url).pathname;
  execFileSync('sh', ['-n', script]);
  assert.throws(
    () => execFileSync('sh', [script, '--handle'], { encoding: 'utf8', stdio: 'pipe' }),
    err => err.status === 2 && /Missing value for --handle/.test(String(err.stdout || err.stderr || ''))
  );
});

test('installAppBundle atomically updates AIM.app bundle in target directory', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aimapp-'));
  try {
    const extracted = path.join(root, 'extracted');
    const target = path.join(root, 'AIM.app');
    mkdirSync(path.join(extracted, 'AIM.app', 'Contents'), { recursive: true });
    mkdirSync(path.join(target, 'Contents'), { recursive: true });
    writeFileSync(path.join(target, 'Contents', 'marker.txt'), 'old');
    writeFileSync(path.join(extracted, 'AIM.app', 'Contents', 'marker.txt'), 'new');

    const events = [];
    const ok = installAppBundle(extracted, { targetPath: target, relaunch: false, log: e => events.push(e) });
    assert.equal(ok, true);
    assert.equal(readFileSync(path.join(target, 'Contents', 'marker.txt'), 'utf8'), 'new');
    assert.equal(events[0]?.outcome, 'app_updated');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('thread binding helpers validate UUIDs, persist bindings, and reset cleanly', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimbind-'));
  try {
    const out = execFileSync(process.execPath, ['-e', `
      import assert from 'node:assert/strict';
      import { getBinding, setBinding } from './home/adapters.mjs';
      const id = '01a1f047-3c05-7a93-853f-c936014a125f';
      assert.equal(getBinding('codex'), null);
      assert.throws(() => setBinding('codex', 'not-a-uuid'), /UUID/);
      const b = setBinding('codex', id, 'my-project');
      assert.equal(b.id, id);
      assert.equal(getBinding('codex').label, 'my-project');
      setBinding('codex', null);
      assert.equal(getBinding('codex'), null);
      const c = setBinding('claude', id, 'claude-chat');
      assert.equal(c.fresh, false);
      const reset = setBinding('claude', null);
      assert.equal(reset.fresh, true);
      assert.notEqual(reset.id, id);
      console.log('bindings-ok');
    `], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, AIM_HOME_DIR: dir }, encoding: 'utf8' });
    assert.match(out, /bindings-ok/);
    assert.ok(tools.some(t => t.name === 'aim_bind'), 'aim_bind MCP tool must be registered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
