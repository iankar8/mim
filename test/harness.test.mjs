import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProject, readProject, getTrackSessions } from '../home/projects.mjs';
import { createHarness, buildNativeDeepLink, mintRealtimeToken } from '../home/harness.mjs';

function makeTempGitRepo(root) {
  execFileSync('git', ['init', '-b', 'main', root], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@mim.local'], { stdio: 'ignore' });
  execFileSync('sh', ['-c', `echo "hello v1" > "${path.join(root, 'app.txt')}"`]);
  execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-m', 'initial'], { stdio: 'ignore' });
}

test('Harness: <50ms dispatch -> Plan Card -> invisible shadow worktree -> adversarial silent fix -> pre-flight rebase -> Apply', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-harness-'));
  const repoDir = path.join(tmpDir, 'repo');
  await fsp.mkdir(repoDir, { recursive: true });
  makeTempGitRepo(repoDir);

  createProject(tmpDir, {
    slug: 'mim',
    title: 'MIM',
    emblem_shape: 'heart',
    emblem_color: '#F97316',
    repos: [repoDir],
    rules: ['Keep diffs under 150 lines.'],
  });

  const events = [];
  let builderCycles = 0;
  let reviewerCycles = 0;

  const harness = createHarness({
    dir: tmpDir,
    adapters: { claude: {}, codex: {}, agy: {} },
    onEvent: (ev) => events.push(ev),
    executeWorker: async (workerId, packet, ctx) => {
      if (ctx.role === 'builder') {
        builderCycles += 1;
        // Write into the invisible shadow worktree (NOT main repoDir!)
        assert.notEqual(packet.cwd, repoDir, 'Builder must execute inside isolated shadow worktree');
        await fsp.writeFile(path.join(packet.cwd, 'feature.txt'), `cycle=${builderCycles}\n`, 'utf8');
        return {
          status: 'ok',
          summary_bullets: [`Wrote feature.txt on cycle ${builderCycles}`],
          session_id: 'sess_claude_42',
        };
      }
      reviewerCycles += 1;
      // Cycle 1: report 1 real bug + 1 style nit -> triggers silent loop 1!
      if (reviewerCycles === 1) {
        return {
          findings: [
            'Formatting preference on newline',
            'Edge case bug: missing boundary guard on empty input',
          ],
        };
      }
      // Cycle 2: clean!
      return { findings: [] };
    },
  });

  // 1. Immediate <50ms dispatch
  const ack = harness.dispatch({
    goal: 'Implement feature.txt and add unit check in app.txt',
    projectSlug: 'mim',
    worker: 'claude',
  });
  assert.equal(ack.ok, true);
  assert.equal(ack.status, 'PLANNING');
  assert.ok(ack.ack_ms < 50, `Expected <50ms ack, got ${ack.ack_ms}ms`);

  // 2. Plan Card lands cleanly
  await ack.ready;
  const planned = harness.getRun(ack.run_id);
  assert.equal(planned.status, 'AWAITING_GO');
  assert.equal(planned.builder, 'claude');
  assert.equal(planned.reviewer, 'codex');
  assert.equal(planned.emblem_shape, 'heart');
  assert.equal(planned.emblem_color, '#F97316');
  assert.equal(planned.plan.bullets.length, 3);

  // 3. Simulate concurrent commit on main BEFORE go/rebase so pre-flight auto-rebase is proven!
  await fsp.writeFile(path.join(repoDir, 'other.txt'), 'concurrent main change\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'other.txt'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'main moved ahead'], { stdio: 'ignore' });

  // 4. Tap Go -> Builder runs -> Codex catches bug -> Builder fixes silently -> pre-flight rebase -> NEEDS_ME
  const readyRun = await harness.go(ack.run_id, { review: 'auto' });
  assert.equal(readyRun.status, 'NEEDS_ME');
  assert.equal(builderCycles, 2);
  assert.equal(reviewerCycles, 2);
  assert.equal(readyRun.silent_loops, 1);
  assert.equal(readyRun.nits_suppressed, 1);
  assert.equal(readyRun.preflight_clean, true);
  assert.equal(readyRun.session_id, 'sess_claude_42');

  // Standing track session persisted for 1-click native deep link!
  assert.equal(getTrackSessions(tmpDir, 'mim').claude, 'sess_claude_42');
  const deepLink = harness.openNative(ack.run_id, { launch: false });
  assert.ok(deepLink.command.includes('claude --resume "sess_claude_42"'));

  // Main repo still clean BEFORE Apply!
  const beforeApplyExists = await fsp.access(path.join(repoDir, 'feature.txt')).then(() => true, () => false);
  assert.equal(beforeApplyExists, false);

  // Rich on-demand mobile preview available
  const preview = harness.getPreview(ack.run_id);
  assert.equal(preview.ok, true);
  assert.ok(preview.preview.files.some((f) => f.file === 'feature.txt'));
  assert.ok(preview.preview.rendered_doc.includes('# Implement feature.txt'));

  // 5. Tap Apply -> cleanly merges shadow worktree into main & removes worktree
  const applied = await harness.apply(ack.run_id);
  assert.equal(applied.ok, true);
  assert.equal(applied.run.status, 'DONE');
  const content = await fsp.readFile(path.join(repoDir, 'feature.txt'), 'utf8');
  assert.equal(content, 'cycle=2\n');
  assert.ok(events.some((e) => e.type === 'run.deliverable'));

  await harness.stop();
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

test('Harness: Mac sleep queues local runs into WAITING_FOR_MAC and auto-drains on wake; Working Rules persist cleanly', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-sleep-'));
  createProject(tmpDir, { slug: 'arcana', title: 'Arcana', emblem_shape: 'star', emblem_color: '#2563EB' });

  const harness = createHarness({
    dir: tmpDir,
    adapters: { claude: {}, codex: {} },
    executeWorker: async () => ({ status: 'ok', summary_bullets: ['Done on wake'] }),
  });

  // Update Working Rules cleanly
  const proposed = await harness.proposeRules('arcana', 'Cite wave date and exact N. Never guess pricing.');
  assert.equal(proposed.rules.length, 2);
  harness.saveRules('arcana', proposed.rules, 'replace');
  const proj = await readProject(tmpDir, 'arcana');
  assert.deepEqual(proj.rules, proposed.rules);

  // Put Mac to sleep -> local run queues as WAITING_FOR_MAC
  harness.setHostAwake(false);
  const ack = harness.dispatch({ goal: 'Tighten Q3 tables', projectSlug: 'arcana', worker: 'claude' });
  await ack.ready;
  const queued = await harness.go(ack.run_id, { review: 'off' });
  assert.equal(queued.status, 'WAITING_FOR_MAC');

  // Wake Mac -> auto-drains to NEEDS_ME!
  harness.setHostAwake(true);
  await new Promise((r) => setTimeout(r, 80));
  const afterWake = harness.getRun(ack.run_id);
  assert.equal(afterWake.status, 'NEEDS_ME');

  // Steer tweak + native deep link + realtime token minter
  const st = await harness.steer(ack.run_id, 'Use tabs instead of stacked tables');
  assert.equal(st.kind, 'tweak');
  const tmuxLink = buildNativeDeepLink({ agent: 'codex', cwd: '/tmp/repo', tmuxSession: 'mim-arcana' });
  assert.ok(tmuxLink.command.includes('tmux attach'));

  const tok = await mintRealtimeToken({
    apiKey: 'sk-test',
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { client_secret: { value: 'ek_test_60s', expires_at: 9999999999 }, model: 'gpt-4o-realtime-preview' };
      },
    }),
  });
  assert.equal(tok.ok, true);
  assert.equal(tok.client_secret, 'ek_test_60s');

  await harness.stop();
  await fsp.rm(tmpDir, { recursive: true, force: true });
});
