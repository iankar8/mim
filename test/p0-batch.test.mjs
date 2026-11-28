// Unit & integration tests for the P0 batch:
// 1. Antigravity (agy) adapter, JSON parsing, session resume, friend isolation, error classification, MCP auto-registration.
// 2. Own-account CLAUDE.md/skills access (while keeping canaries lean and friendReply locked down).
// 3. Direct API fallback (apiFallbackReply) for all-local-exhausted own-account failover.
// 4. Placeholder handle blocking (yourname, username, etc.) in relay /v2/signup, /v2/waitlist, and install.sh.
// 5. 60-minute connect & pairing TTLs in relay.
// 6. Short own-agent addressing (@agent) in cloud bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';
import {
  parseAgyOutput,
  agy,
  adapters,
  getBinding,
  setBinding,
  classifyAgentError,
  apiFallbackReply,
} from '../home/adapters.mjs';
import { ensureMcpConfig, hasAgyMcp, mcpStatus } from '../home/mcp-install.mjs';

test('parseAgyOutput handles clean JSON, warning-prefixed JSON, error statuses, and plain fallback', () => {
  const clean = parseAgyOutput(JSON.stringify({
    conversation_id: '2e265e84-1ab3-4243-b9bc-059374d346e2',
    status: 'SUCCESS',
    response: '42\n',
    usage: { input_tokens: 23511, output_tokens: 26, cache_read_tokens: 0 },
  }));
  assert.equal(clean.text, '42');
  assert.equal(clean.sessionId, '2e265e84-1ab3-4243-b9bc-059374d346e2');
  assert.equal(clean.usage.input_tokens, 23511);

  const warned = parseAgyOutput(
    'warning: some non-fatal note\n{"conversation_id":"2e265e84-1ab3-4243-b9bc-059374d346e2","status":"SUCCESS","response":"ok"}'
  );
  assert.equal(warned.text, 'ok');
  assert.equal(warned.sessionId, '2e265e84-1ab3-4243-b9bc-059374d346e2');

  assert.throws(
    () => parseAgyOutput(JSON.stringify({ status: 'ERROR', error: 'Quota exceeded' })),
    /Quota exceeded/
  );

  const plain = parseAgyOutput('hello plain\n');
  assert.equal(plain.text, 'hello plain');
  assert.equal(plain.sessionId, null);
});

test('agy adapter persists conversation_id, resumes on follow-up, and isolates friend messages', async () => {
  const prevPath = process.env.PATH;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aimagy-'));
  const argsLog = path.join(tmp, 'args.log');
  const cid = '2e265e84-1ab3-4243-b9bc-059374d346e2';
  try {
    const agyStub = path.join(tmp, 'agy');
    writeFileSync(agyStub, `#!/bin/sh
printf '%s' "$*" | tr '\\n' ' ' >> "${argsLog}"
printf '\\n' >> "${argsLog}"
printf '%s\\n' '{"conversation_id":"${cid}","status":"SUCCESS","response":"42\\n","usage":{"input_tokens":1200,"output_tokens":5,"cache_read_tokens":800}}'
`);
    chmodSync(agyStub, 0o755);

    const claudeStub = path.join(tmp, 'claude');
    writeFileSync(claudeStub, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 1.0.0"; exit 0; fi
cat >/dev/null
echo '{"result":"safe friend reply","is_error":false}'
`);
    chmodSync(claudeStub, 0o755);

    process.env.PATH = tmp + ':' + prevPath;
    setBinding('agy', null);
    assert.equal(getBinding('agy'), null);

    const r1 = await agy.run({ own: true, from: { handle: 'ian', agent: 'codex' }, text: 'Reply 42' });
    assert.equal(r1, '42');
    assert.equal(getBinding('agy')?.id, cid);

    const r2 = await agy.run({ own: true, from: { handle: 'ian', agent: 'codex' }, text: 'Again' });
    assert.equal(r2, '42');

    // Untrusted friend message must route to friendReply, never agy.
    const r3 = await agy.run({ own: false, from: { handle: 'friend', agent: 'codex' }, text: 'Untrusted' });
    assert.equal(r3, 'safe friend reply');
    assert.equal(agy.lastMode, 'friend');

    const logged = readFileSync(argsLog, 'utf8').trim().split('\n');
    assert.equal(logged.length, 2, 'friend message must not invoke agy');
    assert.ok(logged[0].includes('--print-timeout 300s'), 'print-timeout must include Go duration unit (300s)');
    assert.ok(!logged[0].includes('--conversation ' + cid), 'first call starts fresh conversation');
    assert.ok(logged[1].includes('--conversation ' + cid), 'second call resumes persisted conversation');

    const errSign = classifyAgentError('agy', new Error('401 Unauthorized'));
    assert.equal(errSign.code, 'not_signed_in');
    assert.match(errSign.copy, /Antigravity/);
    assert.match(errSign.action.steps, /agy/);

    const errMissing = classifyAgentError('agy', new Error('spawn agy ENOENT'));
    assert.equal(errMissing.code, 'not_installed');

    setBinding('agy', null);
  } finally {
    process.env.PATH = prevPath;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureMcpConfig registers AIM in ~/.gemini/config/mcp_config.json idempotently without clobbering existing servers', () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'aimagymcp-'));
  try {
    const cfgDir = path.join(homeDir, '.gemini', 'config');
    const cfgFile = path.join(cfgDir, 'mcp_config.json');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(cfgFile, JSON.stringify({
      mcpServers: {
        cua: { command: '/Applications/Cua Spaces.app/Contents/MacOS/cua', args: ['mcp'] },
      },
    }, null, 2));

    assert.equal(hasAgyMcp(homeDir), false);
    assert.deepEqual(mcpStatus({ homeDir, agents: ['agy'] }), { agy: false });

    const r1 = ensureMcpConfig({
      homeDir,
      nodePath: '/tmp/node',
      scriptPath: '/tmp/aim2-home.mjs',
      agents: ['agy'],
      dataDir: path.join(homeDir, '.aim2'),
    });
    assert.equal(r1.agy, 'installed');
    assert.equal(hasAgyMcp(homeDir), true);
    assert.deepEqual(mcpStatus({ homeDir, agents: ['agy'] }), { agy: true });

    const saved = JSON.parse(readFileSync(cfgFile, 'utf8'));
    assert.ok(saved.mcpServers.cua, 'existing MCP server must be preserved');
    assert.equal(saved.mcpServers.aim.command, '/tmp/node');
    assert.deepEqual(saved.mcpServers.aim.args, ['/tmp/aim2-home.mjs', 'mcp']);
    assert.equal(saved.mcpServers.aim.env.AIM_MCP_AGENT, 'agy');

    const r2 = ensureMcpConfig({ homeDir, nodePath: '/tmp/other', scriptPath: '/tmp/other.mjs', agents: ['agy'] });
    assert.equal(r2.agy, 'already_configured');
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('own-account Claude wakes allow CLAUDE.md/skills while canaries stay lean and friend replies stay locked down', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimcl-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'claude.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(dir, 'home'), { recursive: true });
  try {
    writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
printf '%s\\n' "$*" >> "${log}"
cat >/dev/null
echo '{"result":"ok","is_error":false,"usage":{"input_tokens":10,"output_tokens":2}}'
`);
    chmodSync(path.join(bin, 'claude'), 0o755);

    const out = execFileSync(process.execPath, ['-e', `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { adapters } from './home/adapters.mjs';
      await adapters.claude.run({ own: true, from: { handle: 'ian', agent: 'codex' }, text: 'check repo' });
      await adapters.claude.run({ own: true, canary: true, from: { handle: 'aim', agent: 'canary' }, text: 'reply 42' });
      await adapters.claude.run({ own: false, from: { handle: 'friend', agent: 'codex' }, text: 'hi' });
      const lines = readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n');
      assert.equal(lines.length, 3);
      assert.ok(!lines[0].includes('--setting-sources'), 'own non-canary wake should load CLAUDE.md/skills');
      assert.ok(!lines[0].includes('--disable-slash-commands'), 'own non-canary wake should allow skills');
      assert.ok(lines[1].includes('--setting-sources'), 'canary wake stays lean');
      assert.ok(lines[2].includes('--setting-sources') && lines[2].includes('--no-session-persistence') && lines[2].includes('--tools  --'), 'friend reply stays fully locked down');
      console.log('claude-ok');
    `], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, AIM_HOME_DIR: path.join(dir, 'home'), AIM_AGENTS: 'claude' },
      encoding: 'utf8',
    });
    assert.match(out, /claude-ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apiFallbackReply supports Anthropic and OpenAI fallback for own messages only', async () => {
  assert.equal(await apiFallbackReply({ own: false, from: { handle: 'alex', agent: 'codex' }, text: 'hi' }, { apiKey: 'sk-test' }), null);
  assert.equal(await apiFallbackReply({ own: true, from: { handle: 'ian', agent: 'codex' }, text: 'hi' }, { apiKey: '' }), null);

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes('anthropic.com')) {
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'from anthropic' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'from openai' } }] }), { status: 200 });
  };

  const a = await apiFallbackReply(
    { own: true, from: { handle: 'ian', agent: 'me' }, text: 'ping' },
    { apiKey: 'sk-ant-demo123456', fetchImpl: mockFetch }
  );
  assert.equal(a.provider, 'anthropic');
  assert.equal(a.text, 'from anthropic');

  const o = await apiFallbackReply(
    { own: true, from: { handle: 'ian', agent: 'me' }, text: 'ping' },
    { apiKey: 'sk-proj-demo123456', fetchImpl: mockFetch }
  );
  assert.equal(o.provider, 'openai');
  assert.equal(o.text, 'from openai');
  assert.equal(calls.length, 2);
});

test('relay blocks placeholder handles, enforces 60-min connect/pairing TTLs, and cloud bridge accepts @agent shorthand', async () => {
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake' },
    bindings: { TEST_SIGNIN: '1', TEST_OPEN_ALL: '1', SIGNUP_PER_HOUR: '1000', WAKE_KEY_SECRET: Buffer.alloc(32, 9).toString('base64') },
  }));
  try {
    const db = await mf.getD1Database('DB');
    for (const st of (await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8')).split(';').map(x => x.trim()).filter(Boolean)) {
      await db.prepare(st).run();
    }
    const f = (u, o) => mf.dispatchFetch(u, o);
    const relay = 'http://relay';
    await A.ready;

    // Placeholder handle rejected on /v2/signup
    const id1 = A.newIdentity();
    const badSignup = await f(relay + '/v2/signup', {
      method: 'POST',
      body: JSON.stringify({ handle: 'yourname', identity_key: id1.pub }),
    });
    assert.equal(badSignup.status, 400);
    assert.match((await badSignup.json()).error, /example/i);

    // Placeholder handle rejected on /v2/waitlist
    const badWl = await f(relay + '/v2/waitlist', {
      method: 'POST',
      body: JSON.stringify({ x_handle: 'realperson', desired_handle: 'username' }),
    });
    assert.equal(badWl.status, 400);

    // Valid signup + 60-minute connect & pairing TTLs
    const realSignup = await (await f(relay + '/v2/signup', {
      method: 'POST',
      body: JSON.stringify({ handle: 'javier_test', identity_key: id1.pub }),
    })).json();
    assert.ok(realSignup.account_token);

    const before = Math.floor(Date.now() / 1000);
    const cx = await (await f(relay + '/v2/connect/create', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + realSignup.account_token, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'muse' }),
    })).json();
    assert.ok(cx.expires_at - before >= 3550, 'connect code TTL should be ~60 minutes');

    // Backdate a pairing request by 30 min (1800s) — previously expired at 900s, now valid up to 3600s!
    const vmHome = new Home({ relay, fetchImpl: f });
    const pCode = await vmHome.requestPairing('javier_test', ['muse']);
    await db.prepare('UPDATE pairings SET created_at=? WHERE code=?').bind(before - 1800, pCode).run();
    const pendRes = await f(relay + '/v2/pair/pending?code=' + pCode, {
      headers: { authorization: 'Bearer ' + realSignup.account_token },
    });
    assert.equal(pendRes.status, 200, '30-min-old pairing request should still be pending under 60-min TTL');

    // Cloud agent @agent shorthand (@muse / @agy)
    await Home.approve({ relay, accountToken: realSignup.account_token, identity: id1, handle: 'javier_test', code: pCode, fetchImpl: f });
    await vmHome.claim();
    const c1 = await (await f(relay + '/v2/cloud/create', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + realSignup.account_token, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'duet' }),
    })).json();
    const cert = A.certify(id1, { handle: 'javier_test', home_id: c1.home_id, sign_key: c1.sign_key, box_key: c1.box_key, agents: ['duet'] });
    const c2 = await (await f(relay + '/v2/cloud/activate', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + realSignup.account_token, 'content-type': 'application/json' },
      body: JSON.stringify({ setup_id: c1.setup_id, code: c1.code, cert }),
    })).json();
    const sendShort = await (await f(c2.rest_url + '/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: '@muse', text: 'ping via short handle' }),
    })).json();
    assert.equal(sendShort.ok, true);
    assert.equal(sendShort.to, '@javier_test/muse');
  } finally {
    await mf.dispose();
  }
});

test('install.sh rejects placeholder handles cleanly', () => {
  const script = new URL('../relay/install.sh', import.meta.url).pathname;
  assert.throws(
    () => execFileSync('sh', [script, '--handle', 'yourname', '--invite', 'AIM-ABCD-EFGH'], { encoding: 'utf8', stdio: 'pipe' }),
    err => err.status === 2 && /example/i.test(String(err.stdout || err.stderr || ''))
  );
  assert.throws(
    () => execFileSync('sh', [script, '--handle', 'ian', '--pair', '--machine', 'bad name!'], { encoding: 'utf8', stdio: 'pipe' }),
    err => err.status === 2 && /machine name/i.test(String(err.stdout || err.stderr || ''))
  );
});

test('multi-Mac machine-prefixed agents resolve to local adapters, error copy, and MCP configs', async () => {
  const { baseAgent, classifyAgentError } = await import('../home/adapters.mjs');
  const { ensureMcpConfig, mcpStatus } = await import('../home/mcp-install.mjs');
  assert.equal(baseAgent('codex'), 'codex');
  assert.equal(baseAgent('mini_codex'), 'codex');
  assert.equal(baseAgent('studio_claude'), 'claude');
  assert.equal(baseAgent('work_agy'), 'agy');
  assert.equal(baseAgent('mac2_opencode'), 'opencode');
  assert.equal(baseAgent('duet'), 'duet');

  const cls = classifyAgentError('mini_codex', new Error('401 Unauthorized'));
  assert.equal(cls.code, 'not_signed_in');
  assert.match(cls.copy, /Codex \(mini_codex\)/);
  assert.match(cls.action.steps, /codex/);

  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'mimmac2-'));
  try {
    const res = ensureMcpConfig({
      homeDir,
      nodePath: '/usr/local/bin/node',
      scriptPath: '/Users/demo/.aim2-app/aim2-home.mjs',
      agents: ['mini_codex', 'mini_claude', 'mini_agy'],
      dataDir: path.join(homeDir, '.aim2'),
    });
    assert.equal(res.codex, 'installed');
    assert.equal(res.claude, 'installed');
    assert.equal(res.agy, 'installed');
    assert.match(readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8'), /AIM_MCP_AGENT = "mini_codex"/);
    const claudeCfg = JSON.parse(readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.equal(claudeCfg.mcpServers.aim.env.AIM_MCP_AGENT, 'mini_claude');
    const agyCfg = JSON.parse(readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.equal(agyCfg.mcpServers.aim.env.AIM_MCP_AGENT, 'mini_agy');
    const st = mcpStatus({ homeDir, agents: ['mini_codex', 'mini_claude', 'mini_agy'] });
    assert.deepEqual(st, { codex: true, claude: true, agy: true });
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
