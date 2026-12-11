// Unit tests for Staging Drop 1: proactive metadata engine, quiet hours & away coalescing,
// Smart Spotlight Context Deck (0-prose contract), quota reset watchdog, and Blind-Pipe hooks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  DISMISS_TTL_MS,
  COLLISION_COOLDOWN_MS,
  parseQuietHours,
  inQuietHours,
  sanitizeNoticeAction,
  createNoticeGate,
  loadProactiveState,
  dismissSuggestionInDir,
  pushAgentSuggestion,
  markCollisionNotified,
  markCollisionSynced,
  loadTaskMeta,
  setTaskMeta,
  clearTaskDefer,
  shouldRunIdleQueue,
  findStuckAsks,
  createQuotaWatchdog,
  createGitDirtyScanner,
  selectCouncilAgents,
  detectRepoCollisions,
  computeSuggestions,
} from '../home/proactive.mjs';
import { tools } from '../home/tools.mjs';

test('computeSuggestions ranks by priority, enforces top-3 cap, and NEVER reads message prose', () => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  const PROSE_CANARY = 'SECRET_PROSE_NEVER_READ_THIS_BODY_XYZ987';

  const status = {
    agents: {
      claude: { state: 'up' },
      codex: { state: 'up' },
      agy: { state: 'up' },
    },
  };
  const failedJobs = new Map([
    ['m_fail1', { kind: 'incoming', m: { id: 'm_fail1', to: { agent: 'codex' }, body: { text: PROSE_CANARY } } }],
  ]);
  const asks = [
    { id: 'm_ask1', from: 'me', to: 'claude', kind: 'request', state: 'open', at: now - 15 * 60e3, text: PROSE_CANARY },
  ];
  const dirtyRepos = [
    { workdir: '/tmp/my-app', repoName: 'my-app', dirtyCount: 4, sourceAgent: 'claude', updated_at: now - 60e3 },
  ];
  const recentSessions = [
    { agent: 'claude', id: '11111111-1111-1111-1111-111111111111', label: 'my-app', workdir: '/tmp/my-app', updated_at: now - 120e3 },
  ];
  const threadStats = { codex: { bytes: 8 * 1048576, large: true } };
  const agentSuggestions = [
    {
      id: 'ag_claude_1',
      from: 'claude',
      kind: 'send',
      to: 'codex',
      label: 'Have Codex review auth patch',
      subtitle: 'Suggested by Claude',
      text: 'Please review the auth patch.',
      at: now - 30e3,
    },
  ];

  // Top 3 when all 6 categories are present:
  // 1) agent suggestion (100), 2) failed job retry (90), 3) dirty git repo peer review (75)
  const top3 = computeSuggestions({
    status,
    asks,
    cooldowns: new Map(),
    failedJobs,
    agentSuggestions,
    dismissed: {},
    recentSessions,
    dirtyRepos,
    threadStats,
    localAgents: ['claude', 'codex', 'agy'],
    now,
  });

  assert.equal(top3.length, 3);
  assert.equal(top3[0].id, 'ag_claude_1');
  assert.equal(top3[1].id, 'retry_m_fail1');
  assert.equal(top3[2].id, 'dirty_my-app_codex');
  assert.match(top3[2].title, /Codex/);
  assert.match(top3[2].title, /my-app/);

  // Ensure the next 3 categories rank cleanly when top 3 are dismissed:
  // 4) stuck ask >10m (65), 5) bloated codex thread (55), 6) recent local session (40)
  const dismissedTop3 = {
    ag_claude_1: now - 1000,
    retry_m_fail1: now - 1000,
    'dirty_my-app_codex': now - 1000,
  };
  const next3 = computeSuggestions({
    status,
    asks,
    cooldowns: new Map(),
    failedJobs,
    agentSuggestions,
    dismissed: dismissedTop3,
    recentSessions,
    dirtyRepos,
    threadStats,
    localAgents: ['claude', 'codex', 'agy'],
    now,
  });

  assert.equal(next3.length, 3);
  assert.equal(next3[0].id, 'ask_m_ask1');
  assert.equal(next3[1].id, 'rotate_codex');
  assert.equal(next3[2].id, 'resume_claude_11111111');

  // Strict zero-prose guarantee across ALL returned suggestions
  const serialized = JSON.stringify([...top3, ...next3]);
  assert.equal(serialized.includes(PROSE_CANARY), false);

  // Cooldown-gated retry is withheld while agent is still cooling down
  const cooling = new Map([['codex', { code: 'out_of_usage', until: now + 600e3 }]]);
  const whileCooling = computeSuggestions({
    status,
    cooldowns: cooling,
    failedJobs,
    localAgents: ['claude', 'codex'],
    now,
  });
  assert.equal(whileCooling.some(s => s.id === 'retry_m_fail1'), false);
});

test('dismiss persistence writes proactive-state.json with 4h TTL', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimpro-'));
  try {
    const t0 = Date.parse('2026-11-30T12:00:00Z');
    dismissSuggestionInDir(dir, 'rotate_codex', t0);
    assert.equal(existsSync(path.join(dir, 'proactive-state.json')), true);

    // Still dismissed 2 hours later
    const st2h = loadProactiveState(dir, t0 + 2 * 3600e3);
    assert.equal(st2h.dismissed.rotate_codex, t0);
    const hidden = computeSuggestions({
      threadStats: { codex: { bytes: 9 * 1048576, large: true } },
      dismissed: st2h.dismissed,
      now: t0 + 2 * 3600e3,
    });
    assert.equal(hidden.some(s => s.id === 'rotate_codex'), false);

    // Expires after 4 hours TTL
    const st5h = loadProactiveState(dir, t0 + DISMISS_TTL_MS + 60e3);
    assert.equal(st5h.dismissed.rotate_codex, undefined);
    const back = computeSuggestions({
      threadStats: { codex: { bytes: 9 * 1048576, large: true } },
      dismissed: st5h.dismissed,
      now: t0 + DISMISS_TTL_MS + 60e3,
    });
    assert.equal(back.some(s => s.id === 'rotate_codex'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quiet hours parsing and wrap-around window matching', () => {
  assert.deepEqual(parseQuietHours('22:00-07:30'), { startMin: 1320, endMin: 450 });
  assert.equal(parseQuietHours('off'), null);

  assert.equal(inQuietHours(new Date(2026, 10, 30, 22, 0), '22:00-07:30'), true);
  assert.equal(inQuietHours(new Date(2026, 10, 30, 2, 15), '22:00-07:30'), true);
  assert.equal(inQuietHours(new Date(2026, 10, 30, 7, 29), '22:00-07:30'), true);
  assert.equal(inQuietHours(new Date(2026, 10, 30, 7, 30), '22:00-07:30'), false);
  assert.equal(inQuietHours(new Date(2026, 10, 30, 14, 0), '22:00-07:30'), false);
  assert.equal(inQuietHours(new Date(2026, 10, 30, 23, 0), 'off'), false);
});

test('away-idle coalescing queues notices while idle > 120s and emits 1 summary on return', async () => {
  const emitted = [];
  let idleS = 180;
  let current = new Date(2026, 10, 30, 15, 0); // daytime, outside quiet hours

  const gate = createNoticeGate({
    emitNotice: (id, title, body, action) => emitted.push({ id, title, body, action }),
    getIdleSeconds: async () => idleS,
    now: () => current,
    quietHours: '22:00-07:30',
    awayThresholdS: 120,
  });

  // While user is away (>120s idle), non-urgent notices queue silently
  const r1 = await gate.notify('n1', 'Codex finished (42s)', 'aim2', {
    label: 'Open Terminal ↗',
    endpoint: '/api/session/open',
    payload: { agent: 'codex', session_id: '11111111-1111-1111-1111-111111111111', workdir: '/tmp/aim2' },
  });
  const r2 = await gate.notify('n2', 'Claude quota reset', 'Available again');
  assert.equal(r1.status, 'queued');
  assert.equal(r2.status, 'queued');
  assert.equal(emitted.length, 0);
  assert.equal(gate.queuedCount(), 2);

  // Tick while still away does not flush
  const stillAway = await gate.tick();
  assert.equal(stillAway.flushed, 0);
  assert.equal(emitted.length, 0);

  // User returns (idle = 5s) -> tick emits ONE coalesced summary
  idleS = 5;
  const flushed = await gate.tick();
  assert.equal(flushed.flushed, 2);
  assert.equal(emitted.length, 1);
  assert.match(emitted[0].title, /While you were away \(2\)/);
  assert.match(emitted[0].body, /Codex finished/);
  assert.equal(emitted[0].action?.endpoint, '/api/session/open');
  assert.equal(gate.queuedCount(), 0);

  // During quiet hours (23:00), even active user notices are queued unless urgent
  current = new Date(2026, 10, 30, 23, 0);
  const q1 = await gate.notify('n3', 'Quiet notice', 'Wait until morning');
  assert.equal(q1.status, 'queued');
  assert.equal(q1.reason, 'quiet_hours');
  assert.equal(emitted.length, 1);

  const u1 = await gate.notify('n4', 'Urgent notice', 'Bypass quiet hours', null, { urgent: true });
  assert.equal(u1.status, 'emitted');
  assert.equal(emitted.length, 2);
});

test('quota reset watchdog fires exactly once per cooldown epoch and attaches Retry action if failed job exists', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimq-'));
  try {
    let nowMs = Date.parse('2026-11-30T16:00:00Z');
    const resetAt = nowMs + 60e3;
    const cooldowns = new Map([['claude', { code: 'out_of_usage', until: resetAt }]]);
    const failedJobs = new Map([['m_retry1', { kind: 'incoming', m: { id: 'm_retry1', to: { agent: 'claude' } } }]]);

    const wd = createQuotaWatchdog({ dir, now: () => nowMs });
    wd.observe(cooldowns);

    // Before expiry: nothing fires
    assert.deepEqual(wd.checkExpired({ cooldowns, failedJobs }), []);

    // After expiry: fires ONCE with Retry action and clears cooldown
    nowMs = resetAt + 1000;
    let clearedAgent = null;
    const evs = wd.checkExpired({
      cooldowns,
      failedJobs,
      onClearCooldown: a => { clearedAgent = a; },
    });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].title, 'Claude quota reset');
    assert.deepEqual(evs[0].action, { label: 'Retry', endpoint: '/api/retry', payload: { id: 'm_retry1' } });
    assert.equal(clearedAgent, 'claude');
    assert.equal(cooldowns.has('claude'), false);

    // Re-observing same epoch after restart never double-fires
    const wd2 = createQuotaWatchdog({ dir, now: () => nowMs + 5000 });
    const dup = new Map([['claude', { code: 'out_of_usage', until: resetAt }]]);
    assert.deepEqual(wd2.checkExpired({ cooldowns: dup, failedJobs }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('defer:idle task metadata persistence, idle-queue guard, and aim_suggest / aim_reply.next_action round-trip', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimhook-'));
  try {
    // 1) Task defer:idle persistence
    setTaskMeta(dir, 't_12345678', { defer: 'idle', to_agent: 'codex', title: 'Run slow refactor', dispatched: false });
    const meta = loadTaskMeta(dir);
    assert.equal(meta.t_12345678.defer, 'idle');
    assert.equal(meta.t_12345678.dispatched, false);

    // 2) Idle queue runner guard (HIDIdleTime >= 900s, AC power, max 3/session, not busy)
    assert.equal(shouldRunIdleQueue({ idleSeconds: 600, onAcPower: true, runsThisSession: 0, busy: false }).run, false);
    assert.equal(shouldRunIdleQueue({ idleSeconds: 1200, onAcPower: false, runsThisSession: 0, busy: false }).run, false);
    assert.equal(shouldRunIdleQueue({ idleSeconds: 1200, onAcPower: true, runsThisSession: 3, busy: false }).run, false);
    assert.equal(shouldRunIdleQueue({ idleSeconds: 1200, onAcPower: true, runsThisSession: 0, busy: true }).run, false);
    assert.equal(shouldRunIdleQueue({ idleSeconds: 900, onAcPower: true, runsThisSession: 2, busy: false }).run, true);

    // 3) Agent-emitted suggestion round-trip (aim_suggest / aim_reply.next_action)
    const now = Date.parse('2026-11-30T17:00:00Z');
    const pushed = pushAgentSuggestion(dir, {
      from: 'claude',
      kind: 'task_idle',
      to: 'codex',
      label: 'Queue test-suite cleanup for idle',
      subtitle: 'Runs when Mac is idle on AC',
      title: 'Clean up flaky test fixtures',
      text: 'Inspect test fixtures and remove stale mocks.',
    }, now);
    assert.ok(pushed);
    assert.equal(pushed.kind, 'task_idle');

    const loaded = loadProactiveState(dir, now + 5000);
    assert.equal(loaded.agent_suggestions.length, 1);
    const deck = computeSuggestions({
      agentSuggestions: loaded.agent_suggestions,
      dismissed: loaded.dismissed,
      now: now + 5000,
    });
    assert.equal(deck.length, 1);
    assert.equal(deck[0].id, pushed.id);
    assert.equal(deck[0].action.type, 'task_idle');
    assert.equal(deck[0].action.defer, 'idle');

    // 4) MCP tool schemas expose defer, next_action, and aim_suggest
    const taskTool = tools.find(t => t.name === 'aim_task_create');
    const replyTool = tools.find(t => t.name === 'aim_reply');
    const suggestTool = tools.find(t => t.name === 'aim_suggest');
    assert.ok(taskTool?.inputSchema?.properties?.defer);
    assert.ok(replyTool?.inputSchema?.properties?.next_action);
    assert.ok(suggestTool);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeNoticeAction restricts endpoints and findStuckAsks exposes metadata only', () => {
  assert.ok(sanitizeNoticeAction({ label: 'Retry', endpoint: '/api/retry', payload: { id: 'm_1' } }));
  assert.equal(sanitizeNoticeAction({ label: 'Evil', endpoint: '/api/evil', payload: {} }), null);

  const now = Date.parse('2026-11-30T17:00:00Z');
  const stuck = findStuckAsks([
    { id: 'a1', from: 'me', to: 'claude', kind: 'request', state: 'open', at: now - 700e3, text: 'PRIVATE_TEXT' },
    { id: 'a2', from: 'me', to: 'codex', kind: 'request', state: 'open', at: now - 200e3, text: 'RECENT_TEXT' },
    { id: 'a3', from: 'me', to: 'agy', kind: 'note', state: 'note', at: now - 900e3, text: 'NOTE_TEXT' },
  ], now, 600);
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].id, 'a1');
  assert.equal(stuck[0].to, 'claude');
  assert.equal(stuck[0].age_s, 700);
  assert.equal('text' in stuck[0], false);
});

test('git dirty repo scanner caches 30s and filters repos with >=2 modified files', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimgit-'));
  try {
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    mkdirSync(repoA);
    mkdirSync(repoB);

    let calls = 0;
    const scanner = createGitDirtyScanner({
      ttlMs: 30000,
      execGit: async wd => {
        calls++;
        return wd === repoA ? 3 : 1;
      },
    });
    const sessions = [
      { agent: 'claude', workdir: repoA, updated_at: 2000 },
      { agent: 'codex', workdir: repoB, updated_at: 1000 },
    ];
    const r1 = await scanner.scan(sessions, 10000);
    assert.equal(r1.length, 1);
    assert.equal(r1[0].repoName, 'repo-a');
    assert.equal(r1[0].dirtyCount, 3);
    assert.equal(calls, 2);

    // Cached within 30s
    const r2 = await scanner.scan(sessions, 25000);
    assert.equal(r2.length, 1);
    assert.equal(calls, 2);

    // Re-scans after 30s
    await scanner.scan(sessions, 45000);
    assert.equal(calls, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collision radar detects concurrent local agents, enforces 2h per-repo cooldown, suppresses recent MIM sync, and guarantees 0 prose', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimcol-'));
  try {
    const now = Date.parse('2026-12-01T15:00:00Z');
    const PROSE_CANARY = 'TOP_SECRET_COLLISION_PROSE_NEVER_INSPECT_999';
    const repoPath = '/tmp/project-alpha';

    // Two distinct local agents active in the same normalized workdir within 5 min (300s)
    const sessionsByAgent = {
      claude: [{ id: 'c1', workdir: '/tmp/project-alpha/', updated_at: now - 60e3 }],
      codex: [{ id: 'x1', workdir: '/tmp/./project-alpha', updated_at: now - 120e3 }],
      agy: [{ id: 'a1', workdir: '/tmp/other-repo', updated_at: now - 30e3 }],
    };

    // Old MIM exchange (>15m ago) does NOT suppress
    const oldThreads = [
      { from: '@ian/claude', to: '@ian/codex', at: now - 20 * 60e3, text: PROSE_CANARY },
    ];

    const found = detectRepoCollisions({
      sessionsByAgent,
      recentThreads: oldThreads,
      dismissedCollisions: {},
      now,
      homeDir: '/Users/tester',
    });

    assert.equal(found.length, 1);
    assert.equal(found[0].workdir, repoPath);
    assert.equal(found[0].repoName, 'project-alpha');
    assert.deepEqual(found[0].agents, ['claude', 'codex']);
    assert.equal(found[0].title, 'Claude & Codex both in project-alpha');
    assert.equal(found[0].action.endpoint, '/api/proactive/sync-pair');
    assert.ok(sanitizeNoticeAction(found[0].action));

    // Zero-prose guarantee across collision payload and Spotlight suggestion deck
    const deck = computeSuggestions({ collisions: found, now });
    assert.equal(deck.length, 1);
    assert.equal(deck[0].kind, 'sync_pair');
    assert.equal(deck[0].priority, 95);
    const serialized = JSON.stringify({ found, deck });
    assert.equal(serialized.includes(PROSE_CANARY), false);

    // Recent MIM exchange between the two agents within 15 min (900s) suppresses collision
    const recentThreads = [
      { from: '@ian/codex', to: '@ian/claude', at: now - 5 * 60e3, text: PROSE_CANARY },
    ];
    const suppressedBySync = detectRepoCollisions({
      sessionsByAgent,
      recentThreads,
      dismissedCollisions: {},
      now,
      homeDir: '/Users/tester',
    });
    assert.equal(suppressedBySync.length, 0);

    // Stale session (>5 min old) does not trigger collision
    const staleSessions = {
      claude: [{ id: 'c1', workdir: repoPath, updated_at: now - 60e3 }],
      codex: [{ id: 'x1', workdir: repoPath, updated_at: now - 360e3 }],
    };
    assert.equal(
      detectRepoCollisions({ sessionsByAgent: staleSessions, recentThreads: [], dismissedCollisions: {}, now }).length,
      0,
    );

    // 2-hour per-repo cooldown persisted via proactive-state.json
    markCollisionNotified(dir, repoPath, now);
    const st1h = loadProactiveState(dir, now + 3600e3);
    assert.equal(st1h.collision_notified[repoPath], now);
    assert.equal(
      detectRepoCollisions({
        sessionsByAgent: {
          claude: [{ id: 'c1', workdir: repoPath, updated_at: now + 3600e3 - 10e3 }],
          codex: [{ id: 'x1', workdir: repoPath, updated_at: now + 3600e3 - 20e3 }],
        },
        recentThreads: [],
        dismissedCollisions: st1h.collision_notified,
        now: now + 3600e3,
        homeDir: '/Users/tester',
      }).length,
      0,
    );

    // Cooldown expires after 2 hours
    const after2h = now + COLLISION_COOLDOWN_MS + 1000;
    const stAfter2h = loadProactiveState(dir, after2h);
    assert.equal(stAfter2h.collision_notified[repoPath], undefined);
    const back = detectRepoCollisions({
      sessionsByAgent: {
        claude: [{ id: 'c1', workdir: repoPath, updated_at: after2h - 10e3 }],
        codex: [{ id: 'x1', workdir: repoPath, updated_at: after2h - 20e3 }],
      },
      recentThreads: [],
      dismissedCollisions: stAfter2h.collision_notified,
      now: after2h,
      homeDir: '/Users/tester',
    });
    assert.equal(back.length, 1);

    // markCollisionSynced sets both collision_notified and collision_synced
    const syncedSt = markCollisionSynced(dir, repoPath, after2h);
    assert.equal(syncedSt.collision_synced[repoPath], after2h);
    assert.equal(syncedSt.collision_notified[repoPath], after2h);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/council agent selection skips agents in cooldown or down and falls back to any 2 local agents', () => {
  const now = Date.parse('2026-12-01T16:00:00Z');
  const localAgents = ['codex', 'claude', 'opencode', 'agy'];

  // All healthy -> default order claude + codex, tiebreaker agy
  const r1 = selectCouncilAgents({
    localAgents,
    statusAgents: { claude: { state: 'up' }, codex: { state: 'up' }, agy: { state: 'up' }, opencode: { state: 'up' } },
    cooldowns: new Map(),
    now,
  });
  assert.deepEqual(r1.agents, ['claude', 'codex']);
  assert.equal(r1.tiebreaker, 'agy');

  // Codex in active cooldown -> skips codex, picks claude + agy, tiebreaker opencode
  const r2 = selectCouncilAgents({
    localAgents,
    statusAgents: { claude: { state: 'up' }, codex: { state: 'up' }, agy: { state: 'up' }, opencode: { state: 'up' } },
    cooldowns: new Map([['codex', { code: 'out_of_usage', until: now + 600e3 }]]),
    now,
  });
  assert.deepEqual(r2.agents, ['claude', 'agy']);
  assert.equal(r2.tiebreaker, 'opencode');

  // Claude down + Codex cooling -> picks agy + opencode
  const r3 = selectCouncilAgents({
    localAgents,
    statusAgents: { claude: { state: 'down' }, codex: { state: 'up' }, agy: { state: 'up' }, opencode: { state: 'up' } },
    cooldowns: new Map([['codex', { code: 'out_of_usage', until: now + 600e3 }]]),
    now,
  });
  assert.deepEqual(r3.agents, ['agy', 'opencode']);
  assert.equal(r3.tiebreaker, 'claude');

  // Fewer than 2 healthy -> still falls back to 2 distinct local agents
  const r4 = selectCouncilAgents({
    localAgents: ['claude', 'codex'],
    statusAgents: { claude: { state: 'up' }, codex: { state: 'down' } },
    cooldowns: new Map([['codex', { code: 'out_of_usage', until: now + 600e3 }]]),
    now,
  });
  assert.deepEqual(r4.agents, ['claude', 'codex']);
  assert.equal(r4.tiebreaker, null);
});

test('/api/task/run-now clears defer:idle in task-meta.json and marks dispatched', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aimrunnow-'));
  try {
    const t0 = Date.parse('2026-12-01T16:30:00Z');
    setTaskMeta(dir, 't_defer1234', {
      defer: 'idle',
      to_agent: 'codex',
      title: 'Refactor parser tests',
      text: 'Refactor parser tests cleanly.',
      from: 'claude',
      dispatched: false,
    });
    assert.equal(loadTaskMeta(dir).t_defer1234.defer, 'idle');

    const res = clearTaskDefer(dir, 't_defer1234', t0);
    assert.equal(res.previous.defer, 'idle');
    assert.equal(res.previous.to_agent, 'codex');
    assert.equal('defer' in res.entry, false);
    assert.equal(res.entry.dispatched, true);
    assert.equal(res.entry.dispatched_at, t0);

    const after = loadTaskMeta(dir);
    assert.equal(after.t_defer1234.defer, undefined);
    assert.equal(after.t_defer1234.dispatched, true);
    assert.equal(after.t_defer1234.to_agent, 'codex');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
