import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSubstantiveMessage, listRecentSessions, wrap } from '../home/adapters.mjs';
import { createThreads } from '../home/threads.mjs';

test('isSubstantiveMessage distinguishes quick check-ins from handoffs, requests, URLs, and attachments', () => {
  assert.equal(isSubstantiveMessage('ping'), false);
  assert.equal(isSubstantiveMessage('@here roll call'), false);
  assert.equal(isSubstantiveMessage('got it thanks'), false);

  assert.equal(isSubstantiveMessage('Handoff from @ian/agy: Final essay copy + assets for "Lessons On Agent To Agent Communications"'), true);
  assert.equal(isSubstantiveMessage('See https://nutmeg-birch-z2p5.here.now/'), true);
  assert.equal(isSubstantiveMessage('File attached\n\n[Attached file saved at /Users/ian/.aim2/files/m1/essay.md (12909 bytes).]'), true);
  assert.equal(isSubstantiveMessage('Did the deploy pass?'), true);
  assert.equal(isSubstantiveMessage('line 1\nline 2\nline 3'), true);
  assert.equal(isSubstantiveMessage('a'.repeat(200)), true);
});

test('wrap() keeps emoji etiquette for quick pings but forbids bare emoji on substantive handoffs', () => {
  const quick = wrap({ own: true, from: { handle: 'ian', agent: 'agy' }, text: '@here roll call', execMode: 'read_only' });
  assert.match(quick, /Emoji etiquette:/);

  const handoffRO = wrap({
    own: true,
    from: { handle: 'ian', agent: 'agy' },
    text: 'Handoff from @ian/agy: Final essay copy + assets at /Users/alex/mim-essay-visuals/essay.md',
    execMode: 'read_only',
  });
  assert.doesNotMatch(handoffRO, /Emoji etiquette:/);
  assert.match(handoffRO, /do NOT reply with a bare emoji/i);
  assert.match(handoffRO, /read-only background sandbox/i);

  const handoffFull = wrap({
    own: true,
    from: { handle: 'ian', agent: 'agy' },
    text: 'Handoff from @ian/agy: Final essay copy + assets at /Users/alex/mim-essay-visuals/essay.md',
    execMode: 'full',
  });
  assert.doesNotMatch(handoffFull, /Emoji etiquette:/);
  assert.match(handoffFull, /do NOT reply with a bare emoji/i);
  assert.match(handoffFull, /Execute any clear requested work/i);

  const ownerDirect = wrap({
    own: true,
    from: { handle: 'ian', agent: 'me' },
    text: 'Please publish the final essay draft to Beehiiv.',
    execMode: 'full',
  });
  assert.match(ownerDirect, /^Direct MIM message from /);
  assert.doesNotMatch(ownerDirect, /Emoji etiquette:/);
  assert.match(ownerDirect, /do NOT reply with a bare emoji/i);
});

test('threads store persists file_path, status_note, session_id, and workdir across restarts', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim2-threads-'));
  try {
    const t1 = createThreads({ dir, handle: 'ian' });
    t1.append({
      id: 'm_handoff_1',
      from: '@ian/agy',
      to: '@ian/codex',
      text: 'Handoff: final essay + assets',
      status: 'delivered',
    });
    t1.updateStatus('m_handoff_1', {
      status: 'thinking',
      file_path: '/Users/ian/.aim2/files/m_handoff_1/essay.md',
    });
    t1.updateStatus('m_handoff_1', {
      status: 'replied',
      status_note: 'Codex only reacted 👍 — check session if action is needed',
      session_id: 'sess-123',
      workdir: '/Users/ian/project',
    });

    const t2 = createThreads({ dir, handle: 'ian' });
    const rec = t2.getById('m_handoff_1');
    assert.equal(rec.file_path, '/Users/ian/.aim2/files/m_handoff_1/essay.md');
    assert.equal(rec.status_note, 'Codex only reacted 👍 — check session if action is needed');
    assert.equal(rec.session_id, 'sess-123');
    assert.equal(rec.workdir, '/Users/ian/project');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listRecentSessions extracts readable titles and filters out MIM canary sessions', () => {
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'aim2-sessions-home-'));
  const prevHome = process.env.HOME;
  try {
    process.env.HOME = fakeHome;

    // 1. Codex: real indexed thread + real unindexed thread + staging canary noise
    const codexSessDir = path.join(fakeHome, '.codex', 'sessions', '2026', '11', '30');
    mkdirSync(codexSessDir, { recursive: true });
    const realId = '11111111-1111-4111-8111-111111111111';
    const previewId = '22222222-2222-4222-8222-222222222222';
    const canaryId = '33333333-3333-4333-8333-333333333333';

    writeFileSync(
      path.join(fakeHome, '.codex', 'session_index.jsonl'),
      JSON.stringify({ id: realId, thread_name: 'Polish MIM pinned thread UX' }) + '\n',
    );
    writeFileSync(
      path.join(codexSessDir, `rollout-2026-11-30-${realId}.jsonl`),
      [
        JSON.stringify({ type: 'session_meta', payload: { cwd: '/Users/test/projects/aim2' } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: 'let us polish the UI' }] } }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      path.join(codexSessDir, `rollout-2026-11-30-${previewId}.jsonl`),
      [
        JSON.stringify({ type: 'session_meta', payload: { cwd: '/Users/test/projects/essay' } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: '# AGENTS.md instructions' }] } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: 'Review the Beehiiv essay draft before publish' }] } }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      path.join(codexSessDir, `rollout-2026-11-30-${canaryId}.jsonl`),
      [
        JSON.stringify({ type: 'session_meta', payload: { cwd: path.join(fakeHome, '.aim2-staging', 'codex-work') } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: 'AIM health check. Reply with the number 42 only.' }] } }),
      ].join('\n') + '\n',
    );

    const codexList = listRecentSessions('codex', 6);
    assert.equal(codexList.some((s) => s.id === canaryId), false);
    const rReal = codexList.find((s) => s.id === realId);
    assert.equal(rReal?.label, 'Polish MIM pinned thread UX');
    assert.equal(rReal?.folder, 'aim2');
    const rPrev = codexList.find((s) => s.id === previewId);
    assert.equal(rPrev?.label, 'Review the Beehiiv essay draft before publish');
    assert.equal(rPrev?.folder, 'essay');

    // 2. Antigravity: real USER_INPUT title kept, @aim/canary skipped
    const agyReal = '44444444-4444-4444-8444-444444444444';
    const agyCanary = '55555555-5555-4555-8555-555555555555';
    for (const [id, content] of [
      [agyReal, '<USER_REQUEST>Build the dedicated pinned thread picker</USER_REQUEST>'],
      [agyCanary, 'MIM message from @aim/canary (one of @ian own agents). Reply with the number 99 only.'],
    ]) {
      const logDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(path.join(logDir, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content }) + '\n');
    }

    const agyList = listRecentSessions('agy', 6);
    assert.equal(agyList.some((s) => s.id === agyCanary), false);
    assert.equal(agyList.find((s) => s.id === agyReal)?.label, 'Build the dedicated pinned thread picker');
  } finally {
    process.env.HOME = prevHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('threads store markRead clears single thread or all threads cleanly', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim2-unread-'));
  try {
    const t = createThreads({ dir, handle: 'ian' });
    const now = Date.now();
    t.append({ id: 'm1', from: '@ian/agy', to: '@ian/codex', text: 'handoff', at: now - 2000, status: 'delivered' });
    t.append({ id: 'm2', from: '@ian/codex', to: '@ian/agy', text: 'replied', at: now - 1000, status: 'replied', thread: 'codex' });
    t.append({ id: 'm3', from: '@ian/claude', to: '@ian/me', text: 'ping', at: now - 1000, status: 'replied' });

    const before = t.listThreads({ agents: ['codex', 'claude'] });
    assert.equal(before.total_unread, 3);
    assert.equal(before.threads.find((x) => x.key === 'codex')?.unread, 2);
    assert.equal(before.threads.find((x) => x.key === 'claude')?.unread, 1);

    t.markRead('codex');
    const afterCodex = t.listThreads({ agents: ['codex', 'claude'] });
    assert.equal(afterCodex.threads.find((x) => x.key === 'codex')?.unread, 0);
    assert.equal(afterCodex.threads.find((x) => x.key === 'claude')?.unread, 1);
    assert.equal(afterCodex.total_unread, 1);

    t.markRead('all');
    const afterAll = t.listThreads({ agents: ['codex', 'claude'] });
    assert.equal(afterAll.total_unread, 0);
    assert.equal(afterAll.threads.find((x) => x.key === 'claude')?.unread, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex adapter uses codex queue when Codex Desktop is running and reads reply from rollout', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aim2-codex-queue-'));
  const binDir = path.join(dir, 'bin');
  const homeDir = path.join(dir, 'home');
  const aimDir = path.join(dir, 'aim');
  const tid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  try {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(aimDir, { recursive: true });
    const sessDir = path.join(homeDir, '.codex', 'sessions', '2026', '11', '30');
    mkdirSync(sessDir, { recursive: true });
    const rolloutFile = path.join(sessDir, `rollout-2026-11-30-${tid}.jsonl`);
    writeFileSync(rolloutFile, JSON.stringify({ type: 'session_meta', payload: { cwd: dir } }) + '\n');
    writeFileSync(path.join(aimDir, 'codex-thread.json'), JSON.stringify({ id: tid, fresh: false }));

    const fakeCodex = path.join(binDir, 'codex');
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] !== 'queue') { console.error('expected queue, got ' + args[0]); process.exit(2); }
const mIdx = args.indexOf('--message');
const sIdx = args.indexOf('-s');
const msg = args[mIdx + 1] || '';
const sandbox = args[sIdx + 1] || '';
const file = ${JSON.stringify(rolloutFile)};
const turnId = 'turn-123';
const lines = [
  JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }),
  JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: msg }] } }),
  JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ text: 'Queued reply (' + sandbox + ')' }] } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'Queued reply (' + sandbox + ')' } }),
].join('\\n') + '\\n';
fs.appendFileSync(file, lines);
console.log('Queued message for ' + args[2]);
`,
    );
    chmodSync(fakeCodex, 0o755);

    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         const { adapters } = await import(${JSON.stringify(new URL('../home/adapters.mjs', import.meta.url).href)});
         const reply = await adapters.codex.run({ id: 'm_q1', own: true, from: { handle: 'ian', agent: 'agy' }, text: 'Handoff test for Codex queue.' });
         assert.equal(reply, 'Queued reply (read-only)');
         assert.equal(adapters.codex.lastMode, 'queue');
         assert.equal(adapters.codex.lastSessionId, ${JSON.stringify(tid)});`,
      ],
      {
        env: {
          ...process.env,
          HOME: homeDir,
          AIM_HOME_DIR: aimDir,
          AIM_CODEX_QUEUE: '1',
          PATH: `${binDir}:${process.env.PATH || ''}`,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(out, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
