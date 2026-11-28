// Unit tests for OpenCode adapter, NDJSON output parsing, and MCP auto-registration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ensureMcpConfig, hasOpencodeMcp, mcpStatus } from '../home/mcp-install.mjs';
import { parseOpencodeOutput, opencode, getBinding, setBinding } from '../home/adapters.mjs';

test('parseOpencodeOutput parses NDJSON text parts, sessionID, usage, errors, and plain fallback', () => {
  const ndjson = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc123456789', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc123456789', part: { type: 'text', text: 'Hello ' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc123456789', part: { type: 'text', text: 'from OpenCode!' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc123456789', part: { reason: 'stop', tokens: { input: 120, output: 14, cache: { read: 50, write: 10 } }, cost: 0.01 } }),
  ].join('\n');
  const r = parseOpencodeOutput(ndjson);
  assert.equal(r.text, 'Hello from OpenCode!');
  assert.equal(r.sessionId, 'ses_abc123456789');
  assert.equal(r.tokens.input, 120);
  assert.equal(r.cost, 0.01);

  assert.throws(
    () => parseOpencodeOutput(JSON.stringify({ type: 'error', error: { message: 'Model auth missing' } })),
    /Model auth missing/
  );

  const plain = parseOpencodeOutput('plain text reply\n');
  assert.equal(plain.text, 'plain text reply');
  assert.equal(plain.sessionId, null);
});

test('opencode adapter persists session ID, resumes on follow-up, and routes friend messages away from opencode', async () => {
  const prevPath = process.env.PATH;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aimoc-'));
  const argsLog = path.join(tmp, 'args.log');
  try {
    const ocStub = path.join(tmp, 'opencode');
    writeFileSync(ocStub, `#!/bin/sh
printf '%s' "$*" | tr '\n' ' ' >> "${argsLog}"
printf '\n' >> "${argsLog}"
echo '{"type":"step_start","sessionID":"ses_test12345678","part":{"type":"step-start"}}'
echo '{"type":"text","sessionID":"ses_test12345678","part":{"type":"text","text":"42"}}'
echo '{"type":"step_finish","sessionID":"ses_test12345678","part":{"reason":"stop","tokens":{"input":10,"output":2,"cache":{"read":0,"write":0}},"cost":0.001}}'
`);
    chmodSync(ocStub, 0o755);
    const claudeStub = path.join(tmp, 'claude');
    writeFileSync(claudeStub, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 1.0.0"; exit 0; fi
cat >/dev/null
echo '{"result":"safe friend reply","is_error":false}'
`);
    chmodSync(claudeStub, 0o755);
    process.env.PATH = tmp + ':' + prevPath;

    setBinding('opencode', null);
    assert.equal(getBinding('opencode'), null);

    const r1 = await opencode.run({ own: true, from: { handle: 'ian', agent: 'codex' }, text: 'Reply 42' });
    assert.equal(r1, '42');
    assert.equal(getBinding('opencode')?.id, 'ses_test12345678');

    const r2 = await opencode.run({ own: true, from: { handle: 'ian', agent: 'codex' }, text: 'Again' });
    assert.equal(r2, '42');

    // Friend messages must route to tool-less friendReply (never opencode).
    const r3 = await opencode.run({ own: false, from: { handle: 'friend', agent: 'codex' }, text: 'Hi from friend' });
    assert.equal(r3, 'safe friend reply');
    assert.equal(opencode.lastMode, 'friend');

    const logged = readFileSync(argsLog, 'utf8').trim().split('\n');
    assert.equal(logged.length, 2, 'friend message must not invoke opencode');
    assert.ok(!logged[0].includes('-s ses_test12345678'), 'first call starts fresh session');
    assert.ok(logged[1].includes('-s ses_test12345678'), 'second call resumes persisted session');

    // Cleanup session binding in default DIR
    setBinding('opencode', null);
  } finally {
    process.env.PATH = prevPath;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureMcpConfig registers AIM MCP server in OpenCode config idempotently without clobbering existing servers', () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'aimocmcp-'));
  try {
    const cfgDir = path.join(homeDir, '.config', 'opencode');
    const cfgFile = path.join(cfgDir, 'opencode.json');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(cfgFile, JSON.stringify({
      mcp: {
        other: { type: 'local', command: ['echo', 'hi'], enabled: true },
      },
    }, null, 2));

    assert.equal(hasOpencodeMcp(homeDir), false);
    assert.deepEqual(mcpStatus({ homeDir, agents: ['opencode'] }), { opencode: false });

    const r1 = ensureMcpConfig({
      homeDir,
      nodePath: '/tmp/node',
      scriptPath: '/tmp/aim2-home.mjs',
      agents: ['opencode'],
      dataDir: path.join(homeDir, '.aim2'),
    });
    assert.equal(r1.opencode, 'installed');
    assert.equal(hasOpencodeMcp(homeDir), true);
    assert.deepEqual(mcpStatus({ homeDir, agents: ['opencode'] }), { opencode: true });

    const saved = JSON.parse(readFileSync(cfgFile, 'utf8'));
    assert.ok(saved.mcp.other, 'existing MCP server preserved');
    assert.equal(saved.mcp.aim.type, 'local');
    assert.deepEqual(saved.mcp.aim.command, ['/tmp/node', '/tmp/aim2-home.mjs', 'mcp']);
    assert.equal(saved.mcp.aim.environment.AIM_MCP_AGENT, 'opencode');
    assert.equal(saved.mcp.aim.enabled, true);

    const r2 = ensureMcpConfig({
      homeDir,
      nodePath: '/tmp/other',
      scriptPath: '/tmp/other.mjs',
      agents: ['opencode'],
    });
    assert.equal(r2.opencode, 'already_configured');
    assert.equal(existsSync(cfgFile), true);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
