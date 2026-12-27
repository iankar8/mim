// Apply called directly on the harness (the Mac's local control route) must never land
// unfinished work: while the current attempt's worker runs it declines and touches
// nothing, and an attempt that never got its isolated worktree can't "apply" as empty.
// Every repo here is a throwaway under os.tmpdir() with no remote.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarness } from '../home/harness.mjs';
import { createProject } from '../home/projects.mjs';

delete process.env.TYPESAFE_API_KEY;
delete process.env.OPENAI_API_KEY;
// Keep git away from the real user's config for this process and its children.
const fakeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-apply-busy-home-'));
process.env.HOME = fakeHome;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
test.after(() => fsp.rm(fakeHome, { recursive: true, force: true }));

const T = { timeout: 20000 };
const BUSY = { message: 'Run is still in progress.' };

function gate() {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
}

async function waitUntil(f, ms = 8000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await delay(5);
  }
}

const exists = (p) => fsp.access(p).then(() => true, () => false);

async function setup({ commit = true, worktreeMode, onStatus } = {}) {
  const folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-apply-busy-')));
  const repo = path.join(folder, 'repository');
  const git = (...args) =>
    execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  await fsp.mkdir(repo);
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Synthetic Worker');
  if (commit) {
    await fsp.writeFile(path.join(repo, 'seed.txt'), 'unchanged\n');
    git('add', 'seed.txt');
    git('commit', '-qm', 'fixture');
  }
  createProject(folder, { slug: 'check', title: 'Local test', repos: [repo], rules: [], worktree_mode: worktreeMode });

  const workers = [];
  const statuses = [];
  const ctl = { hold: true };
  const h = {};
  h.harness = createHarness({
    dir: folder,
    adapters: { claude: {} },
    skillDirs: [],
    isOnAcPower: async () => false,
    getSecret: () => null,
    fetchImpl: async () => {
      throw new Error('No network');
    },
    onEvent: (ev) => {
      if (ev.type !== 'run.status' && ev.type !== 'run.deliverable') return;
      statuses.push(ev.run.status);
      onStatus?.(ev, h);
    },
    executeWorker: async (_id, packet) => {
      const cwd = await fsp.realpath(packet.cwd);
      // Never write outside the throwaway folder.
      assert.ok(cwd === repo || cwd.startsWith(repo + path.sep), `worker cwd outside fixture: ${cwd}`);
      const name = workers.length ? 'replacement' : 'original';
      const w = { name, cwd, ...gate() };
      workers.push(w);
      await fsp.writeFile(path.join(cwd, `${name}.txt`), `${name}\n`);
      if (ctl.hold) await w.promise;
      return { status: 'ok', summary_bullets: [name] };
    },
  });
  const checkout = () => ({
    dirty: git('status', '--porcelain').split('\n').filter(Boolean),
    files: readdirSync(repo).filter((f) => f.endsWith('.txt')).sort(),
  });
  const commits = () => (commit ? Number(git('rev-list', '--count', 'HEAD')) : 0);
  const cleanup = async () => {
    for (const w of workers) w.open();
    await h.harness.stop();
    await fsp.rm(folder, { recursive: true, force: true });
  };
  const dispatch = () =>
    h.harness.dispatch({ goal: 'Implement one file', projectSlug: 'check', forcePlanCard: false, worker: 'claude', source: 'phone' });
  return Object.assign(h, { repo, git, workers, statuses, ctl, checkout, commits, cleanup, dispatch });
}

const clean = { dirty: [], files: ['seed.txt'] };

// Apply must decline as busy and leave the run, the worktree and the checkout exactly as they were.
async function assertBusyNoop(h, id, worktreeDir) {
  const before = { status: h.harness.getRun(id).status, commits: h.commits(), seen: h.statuses.length };
  await assert.rejects(h.harness.apply(id), BUSY);
  const run = h.harness.getRun(id);
  assert.equal(run.status, before.status, 'apply changed the status of a running run');
  assert.equal(h.statuses.slice(before.seen).includes('DONE'), false, 'apply reported DONE');
  assert.equal(await exists(worktreeDir), true, 'apply removed the running worktree');
  assert.equal(h.commits(), before.commits, 'apply committed unfinished work');
  assert.deepEqual(h.checkout(), clean);
}

test('apply while the original worker runs declines and touches nothing', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    assert.equal(h.harness.getRun(id).status, 'RUNNING');
    await assertBusyNoop(h, id, h.workers[0].cwd);

    // The worker finishes normally afterwards and its work is still there to apply.
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    assert.deepEqual(h.harness.getPreview(id).preview.files.map((f) => f.file), ['original.txt']);
    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.deepEqual(h.checkout(), { dirty: [], files: ['original.txt', 'seed.txt'] });
  } finally {
    await h.cleanup();
  }
});

test('apply while the worktree is still being created declines', T, async () => {
  let early = null;
  const h = await setup({
    // go() emits RUNNING before it creates the worktree: apply right then.
    onStatus: (ev, hh) => {
      if (!early && ev.run.status === 'RUNNING' && hh.workers.length === 0) {
        early = hh.harness.apply(ev.run.id).then(
          (r) => ({ ok: r.ok }),
          (e) => ({ error: e.message })
        );
      }
    },
  });
  try {
    const ack = h.dispatch();
    await waitUntil(() => early !== null);
    assert.deepEqual(await early, { error: 'Run is still in progress.' });
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    assert.equal(h.workers[0].cwd, path.join(h.repo, '.mim', 'worktrees', id));
    assert.equal(h.harness.getRun(id).status, 'RUNNING');
    assert.equal(h.statuses.includes('DONE'), false);
    assert.deepEqual(h.checkout(), clean);
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
  } finally {
    await h.cleanup();
  }
});

test('apply while a post-pivot replacement worker runs declines and touches nothing', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    const pivot = await h.harness.steer(id, 'start over');
    assert.equal(pivot.kind, 'major_pivot');
    await waitUntil(() => h.workers.length === 2);
    const newDir = h.workers[1].cwd;
    assert.equal(newDir, path.join(h.repo, '.mim', 'worktrees', `${id}-a1`));
    assert.equal(h.harness.getRun(id).status, 'RUNNING');
    await assertBusyNoop(h, id, newDir);
    assert.equal(await exists(h.workers[0].cwd), true, 'apply removed the old worker worktree');

    // Also busy while the replacement runs and the old worker has already returned.
    h.workers[0].open();
    await ack.ready;
    await assertBusyNoop(h, id, newDir);

    h.workers[1].open();
    await pivot.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.deepEqual(h.git('show', '--pretty=format:', '--name-only', 'HEAD').split('\n').filter(Boolean), ['replacement.txt']);
    assert.deepEqual(h.checkout(), { dirty: [], files: ['replacement.txt', 'seed.txt'] });
  } finally {
    await h.cleanup();
  }
});

test('apply after completion lands the work exactly once', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    const start = h.commits();

    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.appliedFiles.map((f) => f.file), ['original.txt']);
    assert.equal(h.harness.getRun(id).status, 'DONE');
    assert.equal(h.commits(), start + 1);
    assert.equal(await exists(h.workers[0].cwd), false);
    assert.deepEqual(h.checkout(), { dirty: [], files: ['original.txt', 'seed.txt'] });

    // A repeated Apply (e.g. a replayed phone command) lands nothing more.
    await h.harness.apply(id);
    assert.equal(h.commits(), start + 1);
    assert.equal(h.harness.getRun(id).status, 'DONE');
  } finally {
    await h.cleanup();
  }
});

test('apply in direct mode still works without a worktree', T, async () => {
  const h = await setup({ worktreeMode: 'direct' });
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    assert.equal(h.workers[0].cwd, h.repo);
    await assert.rejects(h.harness.apply(id), BUSY);
    assert.equal(h.harness.getRun(id).status, 'RUNNING');
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.equal(h.harness.getRun(id).status, 'DONE');
  } finally {
    await h.cleanup();
  }
});

test('apply after a first attempt failed to create its worktree fails clearly, not DONE', T, async () => {
  const h = await setup({ commit: false }); // no HEAD commit: `git worktree add ... HEAD` fails
  try {
    h.ctl.hold = false;
    const ack = h.dispatch();
    await ack.ready;
    const id = ack.run_id;
    assert.equal(h.harness.getRun(id).status, 'FAILED');
    const seen = h.statuses.length;
    const r = await h.harness.apply(id);
    assert.equal(r.ok, false, 'apply reported success for an attempt that never ran');
    assert.match(r.error, /isolated worktree/);
    assert.equal(h.harness.getRun(id).status, 'FAILED');
    assert.equal(h.statuses.slice(seen).includes('DONE'), false);
    assert.equal(h.workers.length, 0);
    assert.equal(h.git('status', '--porcelain'), '');
  } finally {
    await h.cleanup();
  }
});

test('apply after a pivot failed to create its worktree fails clearly, not DONE', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    h.git('branch', `mim/${id}-a1`); // the new attempt's branch is taken, so its worktree can't be made
    h.ctl.hold = false;
    const pivot = await h.harness.steer(id, 'start over');
    await pivot.ready;
    assert.equal(h.harness.getRun(id).status, 'FAILED');
    const start = h.commits();
    const r = await h.harness.apply(id);
    assert.equal(r.ok, false, 'apply reported success for an attempt that never ran');
    assert.match(r.error, /isolated worktree/);
    assert.equal(h.harness.getRun(id).status, 'FAILED');
    assert.equal(h.commits(), start);
    assert.deepEqual(h.checkout(), clean);
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'FAILED');
    assert.deepEqual(h.checkout(), clean);
  } finally {
    await h.cleanup();
  }
});
