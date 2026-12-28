// A Mac Apply merges only into the branch the run's worktree was created from
// and previewed against. If the checkout has switched branch or detached HEAD
// since Preview, Apply declines and changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { createProject } from '../home/projects.mjs';
import { createHarness } from '../home/harness.mjs';

const exists = (p) => fsp.access(p).then(() => true, () => false);

async function setup(t, { worktree_mode } = {}) {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-apply-branch-')));
  const repo = path.join(dir, 'repo');
  await fsp.mkdir(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@mim.local');
  await fsp.writeFile(path.join(repo, 'seed.txt'), 'seed\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');
  createProject(dir, { slug: 'app', title: 'App', repos: [repo], rules: [], ...(worktree_mode && { worktree_mode }) });
  const harness = createHarness({
    dir,
    adapters: { claude: {} },
    skillDirs: [],
    isOnAcPower: async () => false,
    getSecret: () => null,
    fetchImpl: async () => { throw new Error('No network'); },
    executeWorker: async (_id, packet) => {
      await fsp.writeFile(path.join(packet.cwd, 'result.txt'), 'work\n');
      return { status: 'ok', summary_bullets: ['Wrote result.txt'] };
    },
  });
  t.after(async () => {
    await harness.stop();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const ack = harness.dispatch({ goal: 'Write result.txt', projectSlug: 'app', worker: 'claude', forcePlanCard: false, source: 'mac' });
  await ack.ready;
  const id = ack.run_id;
  for (let i = 0; i < 2000 && !['NEEDS_ME', 'FAILED'].includes(harness.getRun(id).status); i++) await pause(5);
  assert.equal(harness.getRun(id).status, 'NEEDS_ME');
  return { harness, id, repo, git };
}

// Everything Apply could touch: checkout, every branch tip, worktrees and the run.
const snapshot = (harness, id, git) => ({
  head: git('rev-parse', 'HEAD'),
  symbolic: git('rev-parse', '--abbrev-ref', 'HEAD'),
  refs: git('for-each-ref', '--format=%(refname) %(objectname)'),
  worktrees: git('worktree', 'list', '--porcelain'),
  status: git('status', '--porcelain'),
  run: harness.getRun(id).status,
});

// The run's shadow worktree (created from main) exists and Preview shows its work.
async function previewed(harness, id, repo, git) {
  const preview = harness.getPreview(id);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.preview.files.map((f) => f.file), ['result.txt']);
  const wt = { worktreeDir: path.join(repo, '.mim', 'worktrees', id), branch: `mim/${id}` };
  assert.equal(await exists(path.join(wt.worktreeDir, 'result.txt')), true);
  assert.equal(git('branch', '--list', wt.branch).replace(/^[*+ ]+/, ''), wt.branch);
  return wt;
}

// A pre-rebase hook in the disposable repo pauses the shadow rebase inside
// Apply's preflight until the test releases it.
async function pauseRebase(repo) {
  const dir = path.dirname(repo);
  const entered = path.join(dir, 'rebase-entered');
  const release = path.join(dir, 'rebase-release');
  await fsp.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true });
  await fsp.writeFile(path.join(repo, '.git', 'hooks', 'pre-rebase'),
    `#!/bin/sh\ntouch '${entered}'\ni=0\nwhile [ ! -f '${release}' ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done\nexit 0\n`, { mode: 0o755 });
  return {
    async entered() {
      for (let i = 0; i < 1000 && !(await exists(entered)); i++) await pause(10);
      assert.equal(await exists(entered), true);
    },
    release: () => fsp.writeFile(release, ''),
  };
}

function commitFile(repo, git, name) {
  return fsp.writeFile(path.join(repo, name), name + '\n').then(() => {
    git('add', name);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  });
}

// After a declined Apply: nothing merged, the shadow branch and worktree kept.
async function keptShadow(harness, id, repo, git, wt, tips) {
  assert.equal(harness.getRun(id).status, 'NEEDS_ME');
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  assert.equal(git('rev-parse', 'main'), tips.main);
  assert.equal(git('rev-parse', 'feature'), tips.feature);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(await exists(path.join(repo, 'result.txt')), false);
  assert.equal(git('ls-tree', '--name-only', 'main', 'result.txt'), '');
  assert.equal(git('ls-tree', '--name-only', 'feature', 'result.txt'), '');
  assert.equal(git('branch', '--list', wt.branch).replace(/^[*+ ]+/, ''), wt.branch);
  assert.equal(git('worktree', 'list', '--porcelain').includes(`worktree ${wt.worktreeDir}\n`), true);
  assert.equal(await fsp.readFile(path.join(wt.worktreeDir, 'result.txt'), 'utf8'), 'work\n');
}

// Switching back to main, Apply merges once into main only.
async function appliesOnMain(harness, id, repo, git, wt, featureTip) {
  git('checkout', '-q', 'main');
  const applied = await harness.apply(id);
  assert.equal(applied.ok, true);
  assert.equal(applied.branch, 'main');
  assert.equal(applied.run.status, 'DONE');
  assert.equal(await fsp.readFile(path.join(repo, 'result.txt'), 'utf8'), 'work\n');
  assert.equal(git('log', '--format=%H', 'main', '--', 'result.txt').split('\n').length, 1);
  assert.equal(git('rev-parse', 'feature'), featureTip);
  assert.equal(git('ls-tree', '--name-only', 'feature', 'result.txt'), '');
  assert.equal(git('branch', '--list', 'mim/*'), '');
  assert.equal(await exists(wt.worktreeDir), false);
}

test('Apply declines when the checkout switches branch while preflight rebases the shadow branch', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  // main moves on with unrelated work, so preflight must rebase the shadow branch.
  const tip = await commitFile(repo, git, 'independent.txt');
  git('branch', 'feature');
  const barrier = await pauseRebase(repo);
  const applying = harness.apply(id);
  await barrier.entered();
  git('checkout', '-q', 'feature');
  await barrier.release();
  const declined = await applying;
  assert.equal(declined.ok, false);
  assert.equal(declined.error, 'Your checkout is on feature; this run was previewed against main. Switch back to main to apply.');
  await keptShadow(harness, id, repo, git, wt, { main: tip, feature: tip });
  // Preflight already rebased the shadow branch onto main. Only the shadow branch moved.
  git('merge-base', '--is-ancestor', tip, wt.branch);
  await appliesOnMain(harness, id, repo, git, wt, tip);
});

test('Apply declines when the checkout switches branch after --ff-only fails, before the fallback merge', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  const featureTip = await commitFile(repo, git, 'independent.txt');
  git('branch', 'feature');
  // A git wrapper on PATH: once armed, after `merge --ff-only` fails in this
  // repo it switches the checkout to feature, just before the fallback merge.
  const dir = path.dirname(repo);
  const bin = path.join(dir, 'bin');
  const armed = path.join(dir, 'switch-armed');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await fsp.mkdir(bin);
  await fsp.writeFile(path.join(bin, 'git'), `#!/bin/sh
if [ "$2" = '${repo}' ] && [ "$3" = merge ] && [ "$4" = --ff-only ] && [ -f '${armed}' ]; then
  rm -f '${armed}'
  '${real}' "$@"; rc=$?
  [ $rc -eq 0 ] || '${real}' -C '${repo}' checkout -q feature
  exit $rc
fi
exec '${real}' "$@"
`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = bin + path.delimiter + PATH;
  t.after(() => { process.env.PATH = PATH; });

  const barrier = await pauseRebase(repo);
  const applying = harness.apply(id);
  await barrier.entered();
  // The paused rebase targets the old main. main gains a commit, so --ff-only fails.
  const mainTip = await commitFile(repo, git, 'other.txt');
  await fsp.writeFile(armed, '');
  await barrier.release();
  const declined = await applying;
  assert.equal(await exists(armed), false);
  assert.equal(declined.ok, false);
  assert.equal(declined.error, 'Your checkout is on feature; this run was previewed against main. Switch back to main to apply.');
  await keptShadow(harness, id, repo, git, wt, { main: mainTip, feature: featureTip });
  await appliesOnMain(harness, id, repo, git, wt, featureTip);
});

test('Apply declines when the checkout switched branch, changes nothing, then applies after switching back', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  git('checkout', '-q', '-b', 'feature');
  await fsp.writeFile(path.join(repo, 'feature.txt'), 'f\n');
  git('add', 'feature.txt');
  git('commit', '-qm', 'feature work');

  const before = snapshot(harness, id, git);
  const declined = await harness.apply(id);
  assert.equal(declined.ok, false);
  assert.equal(declined.error, 'Your checkout is on feature; this run was previewed against main. Switch back to main to apply.');
  assert.deepEqual(snapshot(harness, id, git), before);
  assert.equal(await exists(wt.worktreeDir), true);
  assert.equal(await exists(path.join(repo, 'result.txt')), false);

  git('checkout', '-q', 'main');
  const applied = await harness.apply(id);
  assert.equal(applied.ok, true);
  assert.equal(applied.branch, 'main');
  assert.equal(applied.run.status, 'DONE');
  assert.equal(await fsp.readFile(path.join(repo, 'result.txt'), 'utf8'), 'work\n');
  assert.equal(git('ls-tree', '--name-only', 'feature', 'result.txt'), '');
  assert.equal(git('branch', '--list', 'mim/*'), '');
  assert.equal(await exists(wt.worktreeDir), false);
});

test('Apply declines on a detached HEAD and changes nothing', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  git('checkout', '-q', '--detach');

  const before = snapshot(harness, id, git);
  const declined = await harness.apply(id);
  assert.equal(declined.ok, false);
  assert.equal(declined.error, 'Your checkout is on a detached HEAD; this run was previewed against main. Switch back to main to apply.');
  assert.deepEqual(snapshot(harness, id, git), before);
  assert.equal(await exists(wt.worktreeDir), true);
  assert.equal(await exists(path.join(repo, 'result.txt')), false);
});

test('Apply on the previewed branch merges as before', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  const applied = await harness.apply(id);
  assert.equal(applied.ok, true);
  assert.equal(applied.branch, 'main');
  assert.deepEqual(applied.appliedFiles.map((f) => f.file), ['result.txt']);
  assert.equal(applied.run.status, 'DONE');
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(await fsp.readFile(path.join(repo, 'result.txt'), 'utf8'), 'work\n');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('branch', '--list', 'mim/*'), '');
  assert.equal(await exists(wt.worktreeDir), false);
});

test('A direct-mode run (no worktree) still applies after a branch switch', async (t) => {
  const { harness, id, repo, git } = await setup(t, { worktree_mode: 'direct' });
  // The worker wrote straight into the checkout: no shadow worktree or branch.
  assert.equal(await exists(path.join(repo, '.mim', 'worktrees', id)), false);
  assert.equal(git('branch', '--list', 'mim/*'), '');
  assert.equal(await exists(path.join(repo, 'result.txt')), true);
  git('checkout', '-q', '-b', 'feature');
  const head = git('rev-parse', 'HEAD');
  const applied = await harness.apply(id);
  assert.equal(applied.ok, true);
  assert.equal(applied.run.status, 'DONE');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  assert.equal(await fsp.readFile(path.join(repo, 'result.txt'), 'utf8'), 'work\n');
});
