import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as A from '../client/aim.mjs';
import { resolveSessionTarget } from '../home/adapters.mjs';
import { sanitizeNoticeAction } from '../home/proactive.mjs';
import {
  AGY_HOOK_NAME,
  agyInboxHookStatus,
  ensureAgyInboxHook,
  removeAgyInboxHook,
  renderAgyDesktopBridgeSkill,
  ensureAgyDesktopSkill,
  removeAgyDesktopSkill,
} from '../home/mcp-install.mjs';
import { setSecret, delSecret } from '../home/keychain.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

// =========================================================================
// 1. resolveSessionTarget matrix & ALLOWED_ACTION_ENDPOINTS
// =========================================================================

test('resolveSessionTarget routes codex/queue and agy/desktop to native apps and others to Terminal', () => {
  const sid = '11111111-2222-4333-8444-555555555555';
  const wd = os.tmpdir();

  const cxApp = resolveSessionTarget({ agent: 'codex', session_id: sid, workdir: wd, mode: 'queue' });
  assert.equal(cxApp.target, 'app');
  assert.equal(cxApp.bundleId, 'com.openai.codex');
  assert.equal(cxApp.appName, 'Codex');
  assert.equal(cxApp.label, 'Open in Codex ↗');
  assert.match(cxApp.command, new RegExp(`codex resume ${sid}`));

  // Graceful with missing/invalid session_id when target === 'app'
  const cxAppNoSid = resolveSessionTarget({ agent: 'codex', mode: 'queue', workdir: wd });
  assert.equal(cxAppNoSid.target, 'app');
  assert.equal(cxAppNoSid.bundleId, 'com.openai.codex');
  assert.equal(cxAppNoSid.command, null);

  const agyApp = resolveSessionTarget({ agent: 'agy', session_id: sid, workdir: wd, mode: 'desktop' });
  assert.equal(agyApp.target, 'app');
  assert.equal(agyApp.bundleId, 'com.google.antigravity');
  assert.equal(agyApp.appName, 'Antigravity');
  assert.equal(agyApp.label, 'Open in Antigravity ↗');
  assert.match(agyApp.command, new RegExp(`agy --conversation ${sid}`));

  const agyAppBadSid = resolveSessionTarget({ agent: 'agy', session_id: 'not-a-uuid', mode: 'desktop' });
  assert.equal(agyAppBadSid.target, 'app');
  assert.equal(agyAppBadSid.appName, 'Antigravity');
  assert.equal(agyAppBadSid.command, null);

  // CLI modes route to Terminal
  const cxCli = resolveSessionTarget({ agent: 'codex', session_id: sid, workdir: wd, mode: 'thread' });
  assert.equal(cxCli.target, 'terminal');
  assert.equal(cxCli.appName, 'Terminal');
  assert.equal(cxCli.label, 'Open Terminal ↗');

  const claudeCli = resolveSessionTarget({ agent: 'claude', session_id: sid, workdir: wd, mode: 'thread' });
  assert.equal(claudeCli.target, 'terminal');
  assert.match(claudeCli.command, new RegExp(`claude --resume ${sid}`));

  const ocCli = resolveSessionTarget({ agent: 'opencode', session_id: 'ses_abc1234567', workdir: wd, mode: 'thread' });
  assert.equal(ocCli.target, 'terminal');
  assert.match(ocCli.command, /opencode -s ses_abc1234567/);

  // Terminal targets still validate session_id strictly
  assert.throws(() => resolveSessionTarget({ agent: 'claude', session_id: 'bad', mode: 'thread' }), /Invalid session ID/);
  assert.throws(() => resolveSessionTarget({ agent: 'claude', mode: 'thread' }), /Invalid session ID/);
});

test('ALLOWED_ACTION_ENDPOINTS allows /api/agent/signin', () => {
  const clean = sanitizeNoticeAction({
    label: 'Sign in ↗',
    endpoint: '/api/agent/signin',
    payload: { agent: 'claude' },
  });
  assert.deepEqual(clean, {
    label: 'Sign in ↗',
    endpoint: '/api/agent/signin',
    payload: { agent: 'claude' },
  });
});

// =========================================================================
// 2. Dedicated persistent Codex "MIM Inbox" thread + codex queue routing
// =========================================================================

test('Codex adapter creates dedicated MIM Inbox thread on Turn 1 and routes via codex queue on Turn 2 (opt-out via AIM_CODEX_AUTO_QUEUE=0)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim2-codex-mim-inbox-'));
  const binDir = path.join(dir, 'bin');
  const homeDir = path.join(dir, 'home');
  const aimDir = path.join(dir, 'aim');
  const workDir = path.join(dir, 'proj');
  const tid = '12345678-aaaa-4bbb-8ccc-dddddddddddd';
  try {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(aimDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const sessDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '10');
    mkdirSync(sessDir, { recursive: true });
    const rolloutFile = path.join(sessDir, `rollout-2026-12-10-${tid}.jsonl`);

    // Fake `codex` supporting both `exec` (creates rollout file on Turn 1) and `queue` (appends turn on Turn 2)
    const fakeCodex = path.join(binDir, 'codex');
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const rollout = ${JSON.stringify(rolloutFile)};
const wd = ${JSON.stringify(workDir)};
if (args[0] === 'exec') {
  const oIdx = args.indexOf('-o');
  const outPath = args[oIdx + 1];
  const prompt = args[args.length - 1] || '';
  if (!fs.existsSync(rollout)) {
    fs.writeFileSync(rollout, [
      JSON.stringify({ type: 'session_meta', payload: { cwd: wd } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: prompt }] } }),
    ].join('\\n') + '\\n');
  }
  fs.writeFileSync(outPath, 'Turn 1 fresh reply');
  process.exit(0);
}
if (args[0] === 'queue') {
  const mIdx = args.indexOf('--message');
  const msg = args[mIdx + 1] || '';
  const turnId = 'turn-mim-2';
  const lines = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }),
    JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: msg }] } }),
    JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ text: 'Turn 2 queued MIM Inbox reply' }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'Turn 2 queued MIM Inbox reply' } }),
  ].join('\\n') + '\\n';
  fs.appendFileSync(rollout, lines);
  console.log('Queued');
  process.exit(0);
}
console.error('unexpected codex args:', args);
process.exit(2);
`,
    );
    chmodSync(fakeCodex, 0o755);

    const modUrl = new URL('../home/adapters.mjs', import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import fs from 'node:fs';
         import path from 'node:path';
         const { adapters } = await import(${JSON.stringify(modUrl)});
         const aimDir = ${JSON.stringify(aimDir)};
         const tid = ${JSON.stringify(tid)};

         // Turn 1: no manual codex-thread.json, no codex-mim-thread.json yet -> codex exec creates thread & persists codex-mim-thread.json
         const r1 = await adapters.codex.run({ id: 'm_1', own: true, from: { handle: 'ian', agent: 'grok' }, text: 'Please check the build?' });
         assert.equal(r1, 'Turn 1 fresh reply');
         assert.equal(adapters.codex.lastMode, 'fresh');
         assert.equal(adapters.codex.lastSessionId, tid);
         const saved = JSON.parse(fs.readFileSync(path.join(aimDir, 'codex-mim-thread.json'), 'utf8'));
         assert.equal(saved.id, tid);
         assert.equal(saved.label, 'MIM Inbox');

         // Turn 2: codex-mim-thread.json exists + rollout exists + Codex Desktop running -> routes via codex queue!
         const r2 = await adapters.codex.run({ id: 'm_2', own: true, from: { handle: 'ian', agent: 'grok' }, text: 'Follow up on the build?' });
         assert.equal(r2, 'Turn 2 queued MIM Inbox reply');
         assert.equal(adapters.codex.lastMode, 'queue');
         assert.equal(adapters.codex.lastSessionId, tid);

         // Opt-out via AIM_CODEX_AUTO_QUEUE=0 skips codex-mim-thread.json and runs fresh codex exec
         process.env.AIM_CODEX_AUTO_QUEUE = '0';
         const r3 = await adapters.codex.run({ id: 'm_3', own: true, from: { handle: 'ian', agent: 'grok' }, text: 'Opted out check?' });
         assert.equal(r3, 'Turn 1 fresh reply');
         assert.equal(adapters.codex.lastMode, 'fresh');`,
      ],
      {
        env: {
          ...process.env,
          HOME: homeDir,
          AIM_HOME_DIR: aimDir,
          AIM_WORK_DIR: workDir,
          AIM_CODEX_QUEUE: '1',
          PATH: `${binDir}:${process.env.PATH || ''}`,
        },
        encoding: 'utf8',
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. Antigravity Opt-in Inbox Hook (Phase A) & Desktop Skill (Phase B)
// =========================================================================

test('agy-inbox-hook.mjs is silent when empty, emits valid injectSteps when populated, and debounces PreInvocation > 0', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim2-agy-hook-'));
  const hookScript = path.resolve('home/agy-inbox-hook.mjs');
  try {
    // Empty queue -> 0 stdout
    const outEmpty = execFileSync(process.execPath, [hookScript], {
      env: { ...process.env, AIM_HOME_DIR: dir },
      input: JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'c1' }),
      encoding: 'utf8',
    });
    assert.equal(outEmpty, '');

    // Populate inbox + tasks (include a secret in prompt body to verify it is NEVER echoed)
    const inboxDir = path.join(dir, 'queue', 'agy', 'inbox');
    const tasksDir = path.join(dir, 'queue', 'agy', 'tasks');
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(tasksDir, { recursive: true });
    writeFileSync(
      path.join(inboxDir, 'm_abc123.json'),
      JSON.stringify({ id: 'm_abc123', from: '@ian/grok', prompt: 'SECRET_BODY_DO_NOT_LEAK_999' }),
    );
    writeFileSync(
      path.join(tasksDir, 't_xyz789.json'),
      JSON.stringify({ id: 't_xyz789', from: '@ian/codex', title: 'Verify staging deploy', text: 'SECRET_TASK_BODY' }),
    );

    const outPop = execFileSync(process.execPath, [hookScript], {
      env: { ...process.env, AIM_HOME_DIR: dir },
      input: JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0 }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(outPop);
    const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg, /1 unread MIM message/);
    assert.match(msg, /m_abc123/);
    assert.match(msg, /@ian\/grok/);
    assert.match(msg, /1 waiting MIM task/);
    assert.match(msg, /t_xyz789/);
    assert.match(msg, /Verify staging deploy/);
    assert.match(msg, /aim_inbox/);
    assert.match(msg, /aim_tasks/);
    assert.equal(msg.includes('SECRET_BODY_DO_NOT_LEAK_999'), false);
    assert.equal(msg.includes('SECRET_TASK_BODY'), false);

    // Mid-turn PreInvocation (invocationNum > 0) -> silent debounce
    const outMid = execFileSync(process.execPath, [hookScript], {
      env: { ...process.env, AIM_HOME_DIR: dir },
      input: JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 2 }),
      encoding: 'utf8',
    });
    assert.equal(outMid, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureAgyInboxHook / removeAgyInboxHook merge non-destructively and Phase B desktop skill round-trips', () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'aim2-agy-cfg-'));
  const dataDir = path.join(homeDir, '.aim2');
  try {
    const hooksFile = path.join(homeDir, '.gemini', 'config', 'hooks.json');
    mkdirSync(path.dirname(hooksFile), { recursive: true });
    const existing = {
      'user-lint': {
        PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }],
      },
    };
    writeFileSync(hooksFile, JSON.stringify(existing, null, 2) + '\n');

    assert.equal(agyInboxHookStatus({ homeDir }).enabled, false);
    const r1 = ensureAgyInboxHook({ homeDir, dataDir, nodePath: '/usr/bin/node', scriptPath: '/app/agy-inbox-hook.mjs' });
    assert.equal(r1.status, 'installed');
    assert.equal(agyInboxHookStatus({ homeDir }).enabled, true);

    const merged = JSON.parse(readFileSync(hooksFile, 'utf8'));
    assert.deepEqual(merged['user-lint'], existing['user-lint'], 'existing user hooks must be preserved untouched');
    assert.ok(merged[AGY_HOOK_NAME].SessionStart.length === 1);
    assert.ok(merged[AGY_HOOK_NAME].PreInvocation.length === 1);

    // Idempotent
    const r2 = ensureAgyInboxHook({ homeDir, dataDir, nodePath: '/usr/bin/node', scriptPath: '/app/agy-inbox-hook.mjs' });
    assert.equal(r2.status, 'already_configured');

    // Removal leaves existing user hooks exact
    const rem = removeAgyInboxHook({ homeDir });
    assert.equal(rem.status, 'removed');
    assert.deepEqual(JSON.parse(readFileSync(hooksFile, 'utf8')), existing);
    assert.equal(agyInboxHookStatus({ homeDir }).enabled, false);
    assert.equal(removeAgyInboxHook({ homeDir }).status, 'not_present');

    // Phase B skill helper
    const md = renderAgyDesktopBridgeSkill({ dataDir });
    assert.match(md, /ConversationService\/CreateConversation/);
    assert.match(md, /ConversationService\/UpdateConversation/);
    assert.match(md, /ANTIGRAVITY_LS_ADDRESS/);
    assert.match(md, /ANTIGRAVITY_CSRF_TOKEN/);
    assert.match(md, /"starred":true|starred.*true/);
    assert.match(md, /"tags":\["mim"\]/);

    const sk1 = ensureAgyDesktopSkill({ homeDir, dataDir });
    assert.equal(sk1.status, 'installed');
    assert.equal(existsSync(sk1.path), true);
    assert.equal(ensureAgyDesktopSkill({ homeDir, dataDir }).status, 'already_configured');
    assert.equal(removeAgyDesktopSkill({ homeDir }).status, 'removed');
    assert.equal(existsSync(sk1.path), false);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. Daemon E2E: /api/session/open app vs terminal, coalesced roHandoff,
//    universal fast substantive toast, and single Sign in ↗ failure toast
// =========================================================================

async function createMockRelay() {
  await A.ready;
  const identity = A.newIdentity();
  const handle = `ux_${randomBytes(4).toString('hex')}`;
  const accountToken = 'acct_' + randomBytes(12).toString('hex');
  const macDevice = A.newDevice();
  const vmDevice = A.newDevice();
  const macHomeId = 'h_mac_' + randomBytes(6).toString('hex');
  const vmHomeId = 'h_vm_' + randomBytes(6).toString('hex');
  const macToken = 'ht_mac_' + randomBytes(12).toString('hex');
  const nowS = Math.floor(Date.now() / 1000);
  const certs = new Map([
    [macHomeId, A.certify(identity, { handle, home_id: macHomeId, sign_key: macDevice.sign_pub, box_key: macDevice.box_pub, agents: ['claude'] }, 86400, nowS)],
    [vmHomeId, A.certify(identity, { handle, home_id: vmHomeId, sign_key: vmDevice.sign_pub, box_key: vmDevice.box_pub, agents: ['grok'] }, 30 * 86400, nowS)],
  ]);
  const queues = new Map([[macHomeId, []], [vmHomeId, []]]);
  const ackedIds = new Set();

  function readBody(req) {
    return new Promise((res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try { res(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { res({}); }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === `/v2/identity/${handle}`) {
      return json(200, { handle, identity_key: identity.pub, homes: [...certs.entries()].map(([home_id, cert]) => ({ home_id, cert })) });
    }
    if (u.pathname === '/v2/homes') {
      return json(200, { homes: [...certs.entries()].map(([home_id, cert]) => ({ home_id, agents: cert.payload.agents, last_seen: nowS, on_demand: home_id !== macHomeId, cert })) });
    }
    if (u.pathname === '/v2/friends') return json(200, { friends: [] });
    if (u.pathname === '/v2/home/cert') return json(200, { ok: true });
    if (u.pathname === '/v2/t') return json(200, { ok: true });
    if (u.pathname === '/v2/send') {
      const b = await readBody(req);
      for (const cp of b.copies || []) {
        const q = queues.get(cp.to_home);
        if (q) q.push({ id: b.id, from_handle: handle, from_home: macHomeId, to_agent: b.to_agent, envelope: cp.envelope });
      }
      return json(200, { ok: true, id: b.id, status: 'accepted' });
    }
    if (u.pathname === '/v2/inbox') {
      const msgs = (queues.get(macHomeId) || []).filter((m) => !ackedIds.has(m.id));
      return json(200, { messages: msgs, cert_warning: null, delivery_alerts: [] });
    }
    if (u.pathname === '/v2/ack') {
      const b = await readBody(req);
      for (const id of b.ids || []) ackedIds.add(id);
      return json(200, { ok: true });
    }
    if (u.pathname === '/v2/task/create' || u.pathname === '/v2/task/close') return json(200, { ok: true });
    if (u.pathname === '/v2/task/list') return json(200, { tasks: [] });
    return json(404, { error: 'not found' });
  });

  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${server.address().port}`;
  function enqueueFromVm(toAgent, body, id = 'm_' + randomBytes(8).toString('hex')) {
    const macCert = certs.get(macHomeId);
    const env = A.seal(vmDevice, { handle, agent: 'grok', home: vmHomeId }, { handle, agent: toAgent }, macCert.payload.box_key, body);
    queues.get(macHomeId).push({ id, from_handle: handle, from_home: vmHomeId, to_agent: toAgent, envelope: env });
    return id;
  }
  return {
    url,
    handle,
    identity,
    accountToken,
    macState: { handle, home_id: macHomeId, home_token: macToken, agents: ['claude'], device: macDevice, pins: {} },
    ackedIds,
    enqueueFromVm,
    close: () => new Promise((res) => server.close(res)),
  };
}

test('Daemon E2E: /api/session/open app vs terminal, coalesced roHandoff, fast substantive completion toast, and single Sign in ↗ toast without duplicate health_*', async () => {
  const relay = await createMockRelay();
  const tag = randomBytes(4).toString('hex');
  const tmp = mkdtempSync(path.join(os.tmpdir(), `aim2-ux-${tag}-`));
  const macDir = path.join(tmp, 'mac');
  const binDir = path.join(tmp, 'bin');
  const workDir = path.join(tmp, 'workspace');
  const modeFile = path.join(tmp, 'mode.txt');
  const openModeFile = path.join(tmp, 'open-mode.txt');
  const openLog = path.join(tmp, 'open.log');
  const osascriptLog = path.join(tmp, 'osascript.log');
  const nsMac = `test_ux_${tag}`;
  const apiToken = randomBytes(16).toString('hex');
  const port = 49100 + Math.floor(Math.random() * 600);
  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  mkdirSync(macDir, { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  mkdirSync(workDir, { recursive: true, mode: 0o755 });

  writeFileSync(
    path.join(binDir, 'claude'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 2.0.0-ux"; exit 0; fi
cat >/dev/null
MODE=$(cat "${modeFile}" 2>/dev/null || echo "ok")
case "$MODE" in
  ok)
    echo '{"is_error":false,"result":"Completed the requested review.","session_id":"${sid}","usage":{"input_tokens":10,"output_tokens":10}}'
    exit 0
    ;;
  signin)
    echo '{"type":"result","is_error":true,"result":"Not logged in · Please run /login","session_id":"${sid}"}'
    exit 1
    ;;
esac
`,
    { mode: 0o755 },
  );
  chmodSync(path.join(binDir, 'claude'), 0o755);

  writeFileSync(
    path.join(binDir, 'open'),
    `#!/bin/sh
echo "$*" >> "${openLog}"
OM=$(cat "${openModeFile}" 2>/dev/null || echo "ok")
if [ "$OM" = "fail" ]; then exit 1; fi
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(path.join(binDir, 'open'), 0o755);

  writeFileSync(
    path.join(binDir, 'osascript'),
    `#!/bin/sh
echo "$*" >> "${osascriptLog}"
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(path.join(binDir, 'osascript'), 0o755);

  writeFileSync(modeFile, 'ok');
  writeFileSync(openModeFile, 'ok');
  writeFileSync(path.join(macDir, 'onboarded.json'), JSON.stringify({ at: Date.now() }));
  setSecret(nsMac, {
    handle: relay.handle,
    identity: relay.identity,
    account_token: relay.accountToken,
    api_token: apiToken,
    home: relay.macState,
  });

  let daemon = null;
  let stderr = '';
  const macApi = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: { 'x-aim-token': apiToken, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  try {
    daemon = spawn(process.execPath, [path.resolve('home/daemon.mjs')], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AIM_RELAY: relay.url,
        AIM_HOME_DIR: macDir,
        AIM_KEY_NS: nsMac,
        AIM_PORT: String(port),
        AIM_AGENTS: 'claude',
        AIM_WORK_DIR: workDir,
        AIM_NO_UPDATE: '1',
        AIM_NO_MCP_AUTOCONFIG: '1',
        AIM_PROJECTS_IDLE_SYNC: '0',
        AIM_QUIET_HOURS: 'off',
        AIM_AWAY_IDLE_S: '99999999',
        AIM_CANARIES_MS: '99999999',
        AIM_SELFTEST_MS: '99999999',
        AIM_POLL_MS: '150',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    daemon.stderr.on('data', (d) => { stderr += d.toString(); });
    const up = await waitFor(async () => {
      try { return (await macApi('/api/status')).status === 200; } catch { return false; }
    });
    assert.equal(up, true, `daemon failed to start: ${stderr}`);

    // 1. /api/session/open: codex queue -> native Codex app activation
    const openCodex = await macApi('/api/session/open', { agent: 'codex', session_id: sid, workdir: workDir, mode: 'queue' });
    assert.equal(openCodex.status, 200);
    assert.equal(openCodex.body.ok, true);
    if (process.platform === 'darwin') {
      assert.equal(openCodex.body.launched, true);
      assert.equal(openCodex.body.opened_in, 'app');
      assert.equal(openCodex.body.app_name, 'Codex');
      assert.match(readFileSync(openLog, 'utf8'), /-b com\.openai\.codex/);
    }

    // 2. /api/session/open: agy desktop -> native Antigravity app activation
    const openAgy = await macApi('/api/session/open', { agent: 'agy', session_id: sid, workdir: workDir, mode: 'desktop' });
    assert.equal(openAgy.status, 200);
    if (process.platform === 'darwin') {
      assert.equal(openAgy.body.opened_in, 'app');
      assert.equal(openAgy.body.app_name, 'Antigravity');
      assert.match(readFileSync(openLog, 'utf8'), /-b com\.google\.antigravity/);
    }

    // 3. /api/session/open: codex queue falls back to Terminal when app activation fails
    writeFileSync(openModeFile, 'fail');
    const openFallback = await macApi('/api/session/open', { agent: 'codex', session_id: sid, workdir: workDir, mode: 'queue' });
    assert.equal(openFallback.status, 200);
    assert.equal(openFallback.body.opened_in, 'terminal');
    assert.equal(openFallback.body.app_name, 'Terminal');
    assert.match(openFallback.body.command, new RegExp(`codex resume ${sid}`));
    if (process.platform === 'darwin') {
      assert.equal(openFallback.body.launched, true);
      assert.match(readFileSync(osascriptLog, 'utf8'), /Terminal/);
    }

    // 4. /api/session/open: claude thread -> Terminal directly
    const openClaude = await macApi('/api/session/open', { agent: 'claude', session_id: sid, workdir: workDir, mode: 'thread' });
    assert.equal(openClaude.status, 200);
    assert.equal(openClaude.body.opened_in, 'terminal');
    assert.equal(openClaude.body.app_name, 'Terminal');

    // 5. Coalesced single toast on roHandoff (default agents='read_only'): ONLY ro_<id>, NO done_<id>
    const roMsgId = relay.enqueueFromVm('claude', { text: 'Handoff: please review and update the auth middleware?' });
    assert.equal(await waitFor(async () => {
      if (!relay.ackedIds.has(roMsgId)) return false;
      const st = (await macApi('/api/status')).body;
      return st.notices.some((n) => n.id === 'ro_' + roMsgId);
    }), true, 'roHandoff must emit ro_<id> toast');
    const stRo = (await macApi('/api/status')).body;
    assert.equal(stRo.notices.some((n) => n.id === 'done_' + roMsgId || n.id === 'long_' + roMsgId), false, 'roHandoff must coalesce into ONE toast (no done_/long_ duplicate)');

    // 6. Universal fast substantive completion toast (<25s) when agents='full'
    const polRes = await macApi('/api/exec-policy', { agents: 'full' });
    assert.equal(polRes.status, 200);
    const doneMsgId = relay.enqueueFromVm('claude', { text: 'Please inspect the auth middleware and summarize findings?' });
    const doneNotice = await waitFor(async () => {
      if (!relay.ackedIds.has(doneMsgId)) return null;
      const st = (await macApi('/api/status')).body;
      return st.notices.find((n) => n.id === 'done_' + doneMsgId) || null;
    });
    assert.ok(doneNotice, 'fast substantive handoff must emit done_<id> toast');
    assert.match(doneNotice.title, /^Claude finished \(\d+s\)$/);
    assert.equal(doneNotice.action?.label, 'Open Terminal ↗');
    assert.equal(doneNotice.action?.endpoint, '/api/session/open');
    assert.equal(doneNotice.action?.payload?.agent, 'claude');
    assert.equal(doneNotice.action?.payload?.session_id, sid);
    assert.equal(doneNotice.action?.payload?.mode, 'thread');

    // 7. not_signed_in emits ONE urgent fail_<id> toast with Sign in ↗ and ZERO duplicate health_* toast
    writeFileSync(modeFile, 'signin');
    const signMsgId = relay.enqueueFromVm('claude', { text: 'Please run the database check?' });
    const failNotice = await waitFor(async () => {
      if (!relay.ackedIds.has(signMsgId)) return null;
      const st = (await macApi('/api/status')).body;
      return st.notices.find((n) => n.id === 'fail_' + signMsgId) || null;
    });
    const stSign = (await macApi('/api/status')).body;
    assert.ok(failNotice, 'not_signed_in must emit fail_<id> toast');
    assert.deepEqual(failNotice.action, {
      label: 'Sign in ↗',
      endpoint: '/api/agent/signin',
      payload: { agent: 'claude' },
    });
    const healthNotices = stSign.notices.filter((n) => n.id.startsWith('health_claude_'));
    assert.equal(healthNotices.length, 0, `must NOT emit duplicate health_claude_* toast alongside fail_<id>, got: ${JSON.stringify(healthNotices)}`);
  } finally {
    if (daemon) {
      daemon.kill('SIGTERM');
      await new Promise((res) => daemon.once('exit', res));
    }
    delSecret(nsMac);
    await relay.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
