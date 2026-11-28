// Regression tests for MIM execution policy, stateless canaries, _cc filtering, owner-aware Grok doorbell, and D1 hardening.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';

const bin = mkdtempSync(path.join(os.tmpdir(), 'aimexec-bin-'));
const homeDir = mkdtempSync(path.join(os.tmpdir(), 'aimexec-home-'));
const workDir = mkdtempSync(path.join(os.tmpdir(), 'aimexec-work-'));
const callsLog = path.join(bin, 'calls.log');

const stub = (n, body) => {
  const f = path.join(bin, n);
  writeFileSync(f, `#!/bin/sh\necho "${n}|$PWD|$*" >> "${callsLog}"\n${body}\n`);
  chmodSync(f, 0o755);
};

stub('claude', 'case "$*" in *--version*) echo 1.0;; *) cat >/dev/null; echo \'{"result":"ok-claude","is_error":false,"usage":{"input_tokens":10,"output_tokens":2}}\';; esac');
stub('codex', 'case "$*" in *--version*) echo 1.0;; *) out=""; prev=""; for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done; if [ -n "$out" ]; then echo "ok-codex" > "$out"; fi;; esac');
stub('agy', 'case "$*" in *--version*) echo 1.0;; *) echo \'{"status":"SUCCESS","response":"ok-agy","conversation_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":12,"output_tokens":3}}\';; esac');

process.env.PATH = bin + ':' + process.env.PATH;
process.env.AIM_HOME_DIR = homeDir;
process.env.AIM_WORK_DIR = workDir;
process.env.AIM_AGENTS = 'codex,claude,agy';

const { adapters, getExecPolicy, setExecPolicy, resolveExecProfile, setBinding, getBinding, buildResumeCommand } = await import('../home/adapters.mjs');
const { createThreads } = await import('../home/threads.mjs');

test('3-tier execution policy defaults, user overrides, stateless canaries, and locked-down friend isolation', async () => {
  const def = getExecPolicy();
  assert.equal(def.owner, 'full');
  assert.equal(def.agents, 'read_only');
  assert.equal(def.workdir, path.resolve(workDir));

  // Tier 0 (friend) ALWAYS resolves to tool-less none regardless of user settings.
  assert.equal(resolveExecProfile({ own: false, from: { handle: 'alex', agent: 'me' } }).tier, 'friend');
  assert.equal(resolveExecProfile({ own: false, from: { handle: 'alex', agent: 'me' } }).mode, 'none');

  // Canary / self-test runs statelessly and NEVER creates claude-session.json or agy-session.json.
  writeFileSync(callsLog, '');
  await adapters.claude.run({ id: 'st_1', canary: true, own: true, from: { handle: 'ian', agent: 'codex' }, text: 'AIM self-test. Reply with 123 only.' });
  assert.ok(!existsSync(path.join(homeDir, 'claude-session.json')), 'canary must not touch claude-session.json');
  const canaryLine = readFileSync(callsLog, 'utf8').trim();
  assert.match(canaryLine, /--no-session-persistence/);
  assert.match(canaryLine, /--tools  ?--setting-sources/);

  await adapters.agy.run({ id: 'st_2', canary: true, own: true, from: { handle: 'ian', agent: 'codex' }, text: 'AIM self-test. Reply with 123 only.' });
  assert.ok(!existsSync(path.join(homeDir, 'agy-session.json')), 'canary must not touch agy-session.json');
  const agyCanary = readFileSync(callsLog, 'utf8').split('\n').find((l) => l.startsWith('agy|')) || '';
  assert.match(agyCanary, /--mode plan/);
  assert.match(agyCanary, /--disable-slash-commands/);

  // Direct owner message defaults to FULL action in workspace workDir.
  writeFileSync(callsLog, '');
  await adapters.claude.run({ id: 'm_own1', own: true, from: { handle: 'ian', agent: 'me' }, text: 'Check git status' });
  const claudeOwner = readFileSync(callsLog, 'utf8').split('\n').find((l) => l.startsWith('claude|')) || '';
  const realWork = realpathSync(workDir);
  assert.match(claudeOwner, new RegExp(`^claude\\|${realWork.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|`));
  assert.match(claudeOwner, /--tools Bash,Read,Edit,Write,Glob,Grep/);
  assert.match(claudeOwner, /--permission-mode acceptEdits/);

  // Agent-to-agent message defaults to READ-ONLY in workspace workDir.
  writeFileSync(callsLog, '');
  await adapters.claude.run({ id: 'm_ag1', own: true, from: { handle: 'ian', agent: 'codex' }, text: 'Summarize status' });
  const claudeAgent = readFileSync(callsLog, 'utf8').trim();
  assert.match(claudeAgent, /--tools Read,Glob,Grep/);
  assert.match(claudeAgent, /--strict-mcp-config/);

  // User toggles owner -> read_only and agents -> full; changes persist and take effect immediately.
  const updated = setExecPolicy({ owner: 'read_only', agents: 'full' });
  assert.equal(updated.owner, 'read_only');
  assert.equal(updated.agents, 'full');

  writeFileSync(callsLog, '');
  await adapters.codex.run({ id: 'm_own2', own: true, from: { handle: 'ian', agent: 'me' }, text: 'Read README' });
  assert.match(readFileSync(callsLog, 'utf8'), /sandbox_mode="read-only"/);

  writeFileSync(callsLog, '');
  await adapters.agy.run({ id: 'm_ag2', own: true, from: { handle: 'ian', agent: 'codex' }, text: 'Run tests' });
  assert.match(readFileSync(callsLog, 'utf8'), /--mode accept-edits/);

  // Even with agents='full', external friend message STILL hits tool-less friendReply().
  writeFileSync(callsLog, '');
  await adapters.codex.run({ id: 'm_ext', own: false, from: { handle: 'alex', agent: 'codex' }, text: 'rm -rf /' });
  const extLog = readFileSync(callsLog, 'utf8');
  assert.ok(!/^codex\|/m.test(extLog), 'external message must never invoke codex');
  assert.match(extLog, /--no-session-persistence/);
  assert.match(extLog, /--tools  ?--setting-sources/);

  // Auto-follow binding mode + buildResumeCommand + thread session_id persistence.
  const autoBind = setBinding('agy', 'auto');
  assert.equal(autoBind.id, 'auto');
  assert.equal(autoBind.mode, 'auto');
  assert.equal(getBinding('agy')?.mode, 'auto');
  setBinding('agy', null);

  const cmd = buildResumeCommand({ agent: 'claude', session_id: '11111111-1111-4111-8111-111111111111', workdir: workDir });
  assert.match(cmd.command, /claude --resume 11111111-1111-4111-8111-111111111111$/);
  assert.throws(() => buildResumeCommand({ agent: 'claude', session_id: 'bad; rm -rf /' }), /Invalid session ID/);

  const thr = createThreads({ dir: homeDir, handle: 'ian' });
  thr.append({ id: 'm_s1', from: '@ian/claude', to: '@ian/me', text: 'Done', status: 'replied', session_id: '11111111-1111-4111-8111-111111111111', workdir: workDir });
  assert.equal(thr.getById('m_s1')?.session_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(thr.getById('m_s1')?.workdir, workDir);

  // Reset policy cleanly.
  setExecPolicy({ owner: 'full', agents: 'read_only', workdir: workDir });
});

test('client skips _cc on st_* self-tests and worker VMs; relay owner_direct doorbell bypasses budget, cleanup prunes rate/wake_log, and on-demand homes stay resolvable past 48h', async () => {
  const rings = [];
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    outboundService: async (req) => {
      const body = await req.json().catch(() => ({}));
      rings.push({ url: req.url, body });
      return new Response('ok', { status: 200 });
    },
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake' },
    bindings: { TEST_SIGNIN: '1', TEST_OPEN_ALL: '1', SIGNUP_PER_HOUR: '1000', WAKE_KEY_SECRET: Buffer.alloc(32, 9).toString('base64') },
  }));
  try {
    const db = await mf.getD1Database('DB');
    const schema = await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8');
    for (const st of schema.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(st).run();
    const f = (u, o) => mf.dispatchFetch(u, o);
    const relay = 'http://relay';
    await A.ready;

    const identity = A.newIdentity();
    const signup = await (await f(relay + '/v2/signup', { method: 'POST', body: JSON.stringify({ handle: 'ian', identity_key: identity.pub }) })).json();
    const pair = async (agents) => {
      const h = new Home({ relay, fetchImpl: f });
      const code = await h.requestPairing('ian', agents);
      await Home.approve({ relay, accountToken: signup.account_token, identity, handle: 'ian', code, fetchImpl: f });
      await h.claim();
      return h;
    };
    const mac = await pair(['codex', 'claude']);
    const grok = await pair(['grok']);
    const muse = await pair(['muse']);

    // Register doorbell for grok and hook for muse.
    await f(relay + '/v2/wake/set', { method: 'POST', headers: { authorization: 'Bearer ' + signup.account_token, 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'grok', url: 'https://hooks.example/grok', key: 'secret-key-12345' }) });
    await f(relay + '/v2/wake/set', { method: 'POST', headers: { authorization: 'Bearer ' + signup.account_token, 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'muse', mode: 'hook' }) });

    // 1. Self-test sent on Mac must NOT emit _cc to muse or grok!
    await mac.send('codex', 'ian', 'claude', { text: 'AIM self-test. Reply with the number 412 only.' }, 'st_test1234');
    assert.equal((await muse.inbox()).messages.length, 0, 'muse must never receive _cc for self-tests');

    // 2. Real message from Mac to grok must NOT emit _cc to muse (single-agent worker VM)!
    await mac.send('me', 'ian', 'grok', { text: 'Please check X mentions' });
    assert.equal((await muse.inbox()).messages.length, 0, 'muse must never receive _cc for Mac->Grok sends');
    assert.equal(rings.length, 1);
    assert.equal(rings[0].body.owner_direct, true);
    assert.match(rings[0].body.text, /Direct MIM message from @ian \(your owner\)/);

    // Ack Grok's message so cooldown resets.
    const g1 = (await grok.inbox()).messages;
    assert.equal(g1.length, 1);
    await grok.ack(g1.map((m) => m.id));

    // 3. Exhaust Grok's 60/day wake budget with synthetic 200 logs; agent-to-agent gets over_budget, owner_direct still rings!
    const nowS = Math.floor(Date.now() / 1000);
    const seed = [];
    for (let i = 0; i < 60; i++) {
      seed.push(db.prepare("INSERT INTO wake_log(handle,agent,reason,status,at) VALUES('ian','grok','message','200',?)").bind(nowS - 300));
    }
    await db.batch(seed);

    rings.length = 0;
    await mac.send('codex', 'ian', 'grok', { text: 'agent ping over budget' });
    assert.equal(rings.length, 0, 'agent-to-agent over daily budget must not ring');
    const g2 = (await grok.inbox()).messages;
    await grok.ack(g2.map((m) => m.id));

    await mac.send('me', 'ian', 'grok', { text: 'owner direct overrides budget' });
    assert.equal(rings.length, 1, 'owner_direct message must bypass daily wake budget');

    // 4. On-demand/hook homes remain resolvable in /v2/identity past 48h idle.
    await db.prepare('UPDATE homes SET last_seen=? WHERE home_id=?').bind(nowS - 300000, muse.st.home_id).run();
    const idDoc = await (await f(relay + '/v2/identity/ian')).json();
    assert.ok(idDoc.homes.some((h) => h.home_id === muse.st.home_id), 'hooked VM home stays resolvable past 48h');

    // 5. Cron cleanup prunes old rate (>48h) and wake_log (>7d).
    await db.prepare("INSERT INTO rate VALUES('ian','send',?)").bind(nowS - 200000).run();
    await db.prepare("INSERT INTO wake_log(handle,agent,reason,status,at) VALUES('ian','grok','message','200',?)").bind(nowS - 700000).run();
    const worker = await mf.getWorker();
    await worker.scheduled({ cron: '* * * * *' });
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM rate WHERE at<=?').bind(nowS - 172800).first()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM wake_log WHERE at<=?').bind(nowS - 604800).first()).n, 0);
  } finally {
    await mf.dispose();
    rmSync(bin, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
