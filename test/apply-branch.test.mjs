// A Mac Apply merges only into the branch the run's worktree was created from
// and previewed against. If the checkout has switched branch or detached HEAD
// since Preview, Apply declines and changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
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

// The user's own merge on main. Their branch `other` and main both change
// seed.txt, so merging `other` stops with seed.txt as the only conflict.
// The shadow run only adds result.txt.
const MERGING = 'Finish or abort your in-progress merge first; nothing was changed.';
const STATES = ['unresolved', 'hand-edited', 'staged'];

async function otherBranch(repo, git) {
  git('checkout', '-q', '-b', 'other');
  await fsp.writeFile(path.join(repo, 'seed.txt'), 'other\n');
  git('commit', '-qam', 'other seed');
  git('checkout', '-q', 'main');
  return git('rev-parse', 'other');
}

async function startMerge(repo, git, state) {
  await fsp.writeFile(path.join(repo, 'seed.txt'), 'main\n');
  git('commit', '-qam', 'main seed');
  assert.throws(() => git('merge', '-q', '--no-edit', 'other'), (err) => err.status === 1);
  if (state !== 'unresolved') await fsp.writeFile(path.join(repo, 'seed.txt'), 'resolved\n');
  if (state === 'staged') git('add', 'seed.txt');
}

// Raw bytes (as latin1, one char per byte) of everything the user's merge consists of.
const USER = { mergeHead: ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], index: ['ls-files', '-s'], cached: ['diff', '--cached'],
  unmerged: ['ls-files', '-u'], status: ['status', '--porcelain'], main: ['rev-parse', 'main'] };

async function userState(repo) {
  const state = {};
  for (const [key, args] of Object.entries(USER)) state[key] = spawnSync('git', ['-C', repo, ...args], { encoding: 'latin1' }).stdout;
  state.seed = await fsp.readFile(path.join(repo, 'seed.txt'), 'latin1');
  state.mergeMsg = await fsp.readFile(path.join(repo, '.git', 'MERGE_MSG'), 'latin1').catch(() => null);
  return state;
}

// After a refusal: the run, its preview, shadow branch and worktree are kept.
async function keptPreview(harness, id, repo, git, wt) {
  assert.equal(harness.getRun(id).status, 'NEEDS_ME');
  const preview = harness.getPreview(id);
  assert.equal(preview.ok, true);
  assert.equal(preview.preview.files.some((f) => f.file === 'result.txt'), true);
  assert.equal(git('branch', '--list', wt.branch).replace(/^[*+ ]+/, ''), wt.branch);
  assert.equal(git('worktree', 'list', '--porcelain').includes(`worktree ${wt.worktreeDir}\n`), true);
  assert.equal(await fsp.readFile(path.join(wt.worktreeDir, 'result.txt'), 'utf8'), 'work\n');
  assert.equal(await exists(path.join(repo, 'result.txt')), false);
}

// The user finishes their merge; then Apply lands the run on top of it.
async function commitThenApply(harness, id, repo, git, wt) {
  await fsp.writeFile(path.join(repo, 'seed.txt'), 'resolved\n');
  git('add', 'seed.txt');
  git('commit', '-q', '--no-edit');
  const merged = git('rev-parse', 'HEAD');
  const applied = await harness.apply(id);
  assert.equal(applied.ok, true);
  assert.equal(applied.branch, 'main');
  assert.equal(applied.run.status, 'DONE');
  git('merge-base', '--is-ancestor', merged, 'main');
  assert.equal(await fsp.readFile(path.join(repo, 'result.txt'), 'utf8'), 'work\n');
  assert.equal(await fsp.readFile(path.join(repo, 'seed.txt'), 'utf8'), 'resolved\n');
  assert.equal(spawnSync('git', ['-C', repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 1);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('branch', '--list', 'mim/*'), '');
  assert.equal(await exists(wt.worktreeDir), false);
}

// A git wrapper on PATH. Once armed, it starts the user's staged merge at the
// point `when` picks, saves the user's state under snap/, and runs the real git.
async function userMergeDuringApply(t, repo, when) {
  const dir = path.dirname(repo);
  const bin = path.join(dir, 'bin');
  const snap = path.join(dir, 'snap');
  const armed = path.join(dir, 'merge-armed');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await fsp.mkdir(bin);
  await fsp.mkdir(snap);
  const save = Object.entries(USER).map(([key, args]) => `g ${args.join(' ')} > '${snap}/${key}'`).join('\n');
  await fsp.writeFile(path.join(bin, 'start-merge'), `#!/bin/sh
g() { '${real}' -C '${repo}' "$@"; }
g merge -q --no-edit other >/dev/null 2>&1
printf 'resolved\\n' > '${repo}/seed.txt'
g add seed.txt
${save}
cp '${repo}/seed.txt' '${snap}/seed'
cp '${repo}/.git/MERGE_MSG' '${snap}/mergeMsg'
`, { mode: 0o755 });
  const hook = when === 'after --ff-only fails'
    ? `if [ "$2" = '${repo}' ] && [ "$3" = merge ] && [ "$4" = --ff-only ] && [ -f '${armed}' ]; then
  rm -f '${armed}'
  '${real}' "$@"; rc=$?
  [ $rc -eq 0 ] || '${bin}/start-merge'
  exit $rc
fi`
    : `if [ "$2" = '${repo}' ] && [ "$7" = merge ] && [ "$8" = --no-edit ] && [ -f '${armed}' ]; then
  rm -f '${armed}'
  '${bin}/start-merge'
fi`;
  await fsp.writeFile(path.join(bin, 'git'), `#!/bin/sh\n${hook}\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = bin + path.delimiter + PATH;
  t.after(() => { process.env.PATH = PATH; });
  return {
    arm: () => fsp.writeFile(armed, ''),
    fired: async () => !(await exists(armed)),
    async saved() {
      const state = {};
      for (const key of [...Object.keys(USER), 'seed', 'mergeMsg']) state[key] = await fsp.readFile(path.join(snap, key), 'latin1');
      return state;
    },
  };
}

for (const state of STATES) {
  test(`Apply refuses during the user's ${state} merge on main, keeps it byte-identical, then applies once it is committed`, async (t) => {
    const { harness, id, repo, git } = await setup(t);
    const wt = await previewed(harness, id, repo, git);
    await otherBranch(repo, git);
    await startMerge(repo, git, state);
    const before = await userState(repo);
    assert.equal(before.mergeHead.toString().trim(), git('rev-parse', 'other'));
    assert.equal(before.unmerged.length > 0, state !== 'staged');

    const declined = await harness.apply(id);
    assert.deepEqual(await userState(repo), before);
    assert.equal(declined.ok, false);
    assert.equal(declined.error, MERGING);
    await keptPreview(harness, id, repo, git, wt);
    await commitThenApply(harness, id, repo, git, wt);
  });
}

for (const op of ['cherry-pick', 'revert']) {
  test(`Apply refuses during the user's stopped ${op} on main and changes nothing`, async (t) => {
    const { harness, id, repo, git } = await setup(t);
    const wt = await previewed(harness, id, repo, git);
    await otherBranch(repo, git);
    await fsp.writeFile(path.join(repo, 'seed.txt'), 'main\n');
    git('commit', '-qam', 'main seed');
    await fsp.writeFile(path.join(repo, 'seed.txt'), 'again\n');
    git('commit', '-qam', 'main seed again');
    assert.throws(() => git(op, op === 'revert' ? 'HEAD~1' : 'other'), (err) => err.status === 1);
    const before = snapshot(harness, id, git);
    const seed = await fsp.readFile(path.join(repo, 'seed.txt'), 'latin1');
    const declined = await harness.apply(id);
    assert.equal(declined.ok, false);
    assert.equal(declined.error, `Finish or abort your in-progress ${op} first; nothing was changed.`);
    assert.deepEqual(snapshot(harness, id, git), before);
    assert.equal(await fsp.readFile(path.join(repo, 'seed.txt'), 'latin1'), seed);
    await keptPreview(harness, id, repo, git, wt);
  });
}

test('Apply refuses when the user starts a merge on main while preflight rebases the shadow branch', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  await otherBranch(repo, git);
  await commitFile(repo, git, 'independent.txt');
  const barrier = await pauseRebase(repo);
  const applying = harness.apply(id);
  await barrier.entered();
  await startMerge(repo, git, 'staged');
  const before = await userState(repo);
  await barrier.release();
  const declined = await applying;
  assert.deepEqual(await userState(repo), before);
  assert.equal(declined.ok, false);
  assert.equal(declined.error, MERGING);
  await keptPreview(harness, id, repo, git, wt);
  await commitThenApply(harness, id, repo, git, wt);
});

test('Apply refuses when the user starts a merge on main after --ff-only fails, before the fallback merge', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  await otherBranch(repo, git);
  await commitFile(repo, git, 'independent.txt');
  const user = await userMergeDuringApply(t, repo, 'after --ff-only fails');
  const barrier = await pauseRebase(repo);
  const applying = harness.apply(id);
  await barrier.entered();
  // The paused rebase targets the old main. main gains a commit, so --ff-only fails.
  await fsp.writeFile(path.join(repo, 'seed.txt'), 'main\n');
  git('commit', '-qam', 'main seed');
  await user.arm();
  await barrier.release();
  const declined = await applying;
  assert.equal(await user.fired(), true);
  assert.deepEqual(await userState(repo), await user.saved());
  assert.equal(declined.ok, false);
  assert.equal(declined.error, MERGING);
  await keptPreview(harness, id, repo, git, wt);
  await commitThenApply(harness, id, repo, git, wt);
});

test('A fallback merge that fails on a merge Apply did not start never aborts it', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  const other = await otherBranch(repo, git);
  await commitFile(repo, git, 'independent.txt');
  // The user's merge starts in the gap after Apply's last check, just before
  // its own `merge --no-edit`, which then fails on the user's MERGE_HEAD.
  const user = await userMergeDuringApply(t, repo, 'just before merge --no-edit');
  const barrier = await pauseRebase(repo);
  const applying = harness.apply(id);
  await barrier.entered();
  await fsp.writeFile(path.join(repo, 'seed.txt'), 'main\n');
  git('commit', '-qam', 'main seed');
  await user.arm();
  await barrier.release();
  const declined = await applying;
  assert.equal(await user.fired(), true);
  const after = await userState(repo);
  assert.deepEqual(after, await user.saved());
  assert.equal(after.mergeHead.toString().trim(), other);
  assert.equal(declined.ok, false);
  await keptPreview(harness, id, repo, git, wt);
  await commitThenApply(harness, id, repo, git, wt);
});

test('A fallback merge Apply started that conflicts is still aborted cleanly', async (t) => {
  const { harness, id, repo, git } = await setup(t);
  const wt = await previewed(harness, id, repo, git);
  await commitFile(repo, git, 'independent.txt');
  const barrier = await pauseRebase(repo);
  const applying = harness.apply(id);
  await barrier.entered();
  // main adds its own result.txt: --ff-only fails and the fallback merge conflicts.
  await fsp.writeFile(path.join(repo, 'result.txt'), 'main\n');
  git('add', 'result.txt');
  git('commit', '-qm', 'main result');
  const mainTip = git('rev-parse', 'main');
  await barrier.release();
  const declined = await applying;
  assert.equal(declined.ok, false);
  assert.notEqual(declined.error, MERGING);
  assert.equal(spawnSync('git', ['-C', repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 1);
  assert.equal(git('ls-files', '-u'), '');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), mainTip);
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(await fsp.readFile(path.join(repo, 'result.txt'), 'utf8'), 'main\n');
  assert.equal(harness.getRun(id).status, 'NEEDS_ME');
  assert.equal(git('branch', '--list', wt.branch).replace(/^[*+ ]+/, ''), wt.branch);
  assert.equal(await fsp.readFile(path.join(wt.worktreeDir, 'result.txt'), 'utf8'), 'work\n');
});
