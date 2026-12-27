// A "start over" pivot on an isolated Git project gets its own worktree: the user's
// checkout stays untouched until Apply, Preview and Apply see only the new attempt,
// and no worktree is removed while its worker is still running.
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
const fakeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-pivot-home-'));
process.env.HOME = fakeHome;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
test.after(() => fsp.rm(fakeHome, { recursive: true, force: true }));

const T = { timeout: 20000 };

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

// `jev` answers the planner/classifier by question key; without it the offline heuristics run.
async function setup({ commit = true, worktreeMode, jev = null } = {}) {
  const folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-pivot-wt-')));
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
  const events = [];
  const ctl = { hold: true }; // false: later workers return at once instead of waiting
  const harness = createHarness({
    dir: folder,
    adapters: { claude: {} },
    skillDirs: [],
    isOnAcPower: async () => false,
    getSecret: (k) => (jev && k === 'typesafe_api_key' ? 'test-key' : null),
    fetchImpl: async (_url, init) => {
      if (!jev) throw new Error('No network');
      const answers = await jev(Object.keys(JSON.parse(init.body).questions || {}));
      return { ok: true, status: 200, json: async () => ({ answers }) };
    },
    onEvent: (ev) => events.push(ev),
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
  // User-visible state of the primary checkout (ignoring MIM's excluded .mim/ folder).
  const checkout = () => ({
    dirty: git('status', '--porcelain').split('\n').filter(Boolean),
    files: readdirSync(repo).filter((f) => f.endsWith('.txt')).sort(),
  });
  const worktrees = () =>
    git('worktree', 'list', '--porcelain')
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => path.relative(repo, l.slice(9)) || '.');
  const branches = () => git('branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
  const cleanup = async () => {
    for (const w of workers) w.open();
    await harness.stop();
    await fsp.rm(folder, { recursive: true, force: true });
  };
  const dispatch = () =>
    harness.dispatch({ goal: 'Implement one file', projectSlug: 'check', forcePlanCard: false, worker: 'claude', source: 'phone' });
  return { harness, repo, git, workers, events, ctl, checkout, worktrees, branches, cleanup, dispatch };
}

const clean = { dirty: [], files: ['seed.txt'] };

test('single run keeps the original worktree name and applies normally', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    assert.equal(h.workers[0].cwd, path.join(h.repo, '.mim', 'worktrees', id));
    assert.deepEqual(h.branches(), ['main', `mim/${id}`]);
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    assert.deepEqual(h.checkout(), clean);
    assert.deepEqual(h.harness.getPreview(id).preview.files.map((f) => f.file), ['original.txt']);
    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.deepEqual(h.git('show', '--pretty=format:', '--name-only', 'HEAD').split('\n').filter(Boolean), ['original.txt']);
    assert.deepEqual(h.checkout(), { dirty: [], files: ['original.txt', 'seed.txt'] });
    assert.deepEqual(h.worktrees(), ['.']);
    assert.deepEqual(h.branches(), ['main']);
  } finally {
    await h.cleanup();
  }
});

test('apply after a pivot lands only the replacement; the checkout stays clean until then', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    const oldDir = h.workers[0].cwd;

    const pivot = await h.harness.steer(id, 'start over');
    assert.equal(pivot.kind, 'major_pivot');
    await waitUntil(() => h.workers.length === 2);
    const newDir = h.workers[1].cwd;
    assert.notEqual(newDir, h.repo, 'pivot worker wrote into the primary checkout');
    assert.notEqual(newDir, oldDir, 'pivot worker reused the old attempt worktree');
    assert.equal(newDir, path.join(h.repo, '.mim', 'worktrees', `${id}-a1`));
    assert.deepEqual(h.checkout(), clean);

    h.workers[1].open();
    await pivot.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    assert.deepEqual(h.harness.getPreview(id).preview.files.map((f) => f.file), ['replacement.txt']);
    // The old worker is still running: its worktree must still be there.
    assert.equal(await exists(oldDir), true, 'old worktree removed while its worker was running');

    h.workers[0].open();
    await ack.ready;
    // The superseded attempt cleaned up only its own worktree.
    assert.equal(await exists(oldDir), false, 'old attempt left its worktree behind');
    assert.equal(await exists(newDir), true, 'old attempt removed the new attempt worktree');
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    assert.deepEqual(h.harness.getPreview(id).preview.files.map((f) => f.file), ['replacement.txt']);
    assert.deepEqual(h.checkout(), clean);

    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.deepEqual(h.git('show', '--pretty=format:', '--name-only', 'HEAD').split('\n').filter(Boolean), ['replacement.txt']);
    assert.deepEqual(h.checkout(), { dirty: [], files: ['replacement.txt', 'seed.txt'] });
    assert.deepEqual(h.worktrees(), ['.']);
    assert.deepEqual(h.branches(), ['main']);
  } finally {
    await h.cleanup();
  }
});

test('cancel after a pivot leaves the checkout clean and never removes an active worktree', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    const oldDir = h.workers[0].cwd;
    const pivot = await h.harness.steer(id, 'start over');
    await waitUntil(() => h.workers.length === 2);
    const newDir = h.workers[1].cwd;
    assert.notEqual(newDir, h.repo, 'pivot worker wrote into the primary checkout');

    const t0 = performance.now();
    const cancelled = await h.harness.cancel(id);
    const cancelMs = performance.now() - t0;
    assert.equal(cancelled.run.status, 'CANCELLED');
    assert.ok(cancelMs < 1000, `cancel took ${cancelMs} ms`);
    // Both workers are still running, so both worktrees must still exist.
    assert.equal(await exists(newDir), true, 'cancel removed the active worker worktree');
    assert.equal(await exists(oldDir), true, 'cancel removed the old active worker worktree');
    assert.deepEqual(h.checkout(), clean);

    h.workers[1].open();
    await pivot.ready;
    assert.equal(await exists(newDir), false, 'cancelled attempt left its worktree behind');
    assert.equal(await exists(oldDir), true);
    h.workers[0].open();
    await ack.ready;
    await delay(20);
    assert.equal(h.harness.getRun(id).status, 'CANCELLED');
    assert.equal(await exists(oldDir), false);
    assert.deepEqual(h.checkout(), clean);
    assert.deepEqual(h.worktrees(), ['.']);
    assert.deepEqual(h.branches(), ['main']);
  } finally {
    await h.cleanup();
  }
});

test('cancel with no active worker discards the worktree at once', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'NEEDS_ME');
    await h.harness.cancel(id);
    assert.equal(await exists(h.workers[0].cwd), false);
    assert.deepEqual(h.worktrees(), ['.']);
    assert.deepEqual(h.branches(), ['main']);
    assert.deepEqual(h.checkout(), clean);
  } finally {
    await h.cleanup();
  }
});

test('a pivot whose worktree cannot be created fails visibly and writes nothing to the checkout', T, async () => {
  const h = await setup();
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    const id = ack.run_id;
    // Take the new attempt's branch name so `git worktree add` fails.
    // (Before per-attempt names, the retry reused `mim/<id>`, which also fails.)
    h.git('branch', `mim/${id}-a1`);
    h.ctl.hold = false; // if a pivot worker runs anyway, let it finish so the test fails, not hangs
    const pivot = await h.harness.steer(id, 'start over');
    await pivot.ready;
    const run = h.harness.getRun(id);
    assert.equal(run.status, 'FAILED');
    assert.match(run.error || '', /^Could not create an isolated worktree: /);
    assert.ok(
      h.events.some((e) => e.type === 'run.status' && e.run.status === 'FAILED' && /isolated worktree/.test(e.run.error)),
      'no run.status FAILED event'
    );
    assert.equal(h.workers.length, 1, 'a worker ran without isolation');
    assert.deepEqual(h.checkout(), clean);
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(id).status, 'FAILED');
    assert.deepEqual(h.checkout(), clean);
  } finally {
    await h.cleanup();
  }
});

test('a first attempt whose worktree cannot be created fails visibly', T, async () => {
  const h = await setup({ commit: false }); // no HEAD commit: `git worktree add ... HEAD` fails
  try {
    h.ctl.hold = false;
    const ack = h.dispatch();
    await ack.ready;
    const run = h.harness.getRun(ack.run_id);
    assert.equal(run.status, 'FAILED');
    assert.match(run.error || '', /^Could not create an isolated worktree: /);
    assert.equal(h.workers.length, 0, 'a worker ran without isolation');
    assert.deepEqual(h.git('status', '--porcelain'), '');
  } finally {
    await h.cleanup();
  }
});

test('an apply sent while a pivot re-plans a Plan Card run is refused and commits nothing', T, async () => {
  const planner = gate();
  const flags = { hold: false, waiting: false };
  const h = await setup({
    jev: async (keys) => {
      if (keys.includes('kind')) return { kind: { choice: 'major_pivot' } };
      if (keys.includes('mutates_or_multistep')) {
        if (flags.hold) {
          flags.waiting = true;
          await planner.promise;
        }
        return { mutates_or_multistep: { noul: 0.9 } };
      }
      return {};
    },
  });
  let applying;
  try {
    h.ctl.hold = false;
    const ack = h.harness.dispatch({ goal: 'Implement one file', projectSlug: 'check', worker: 'claude' });
    await ack.ready;
    const id = ack.run_id;
    const status = () => h.harness.getRun(id).status;
    assert.equal(status(), 'AWAITING_GO');
    await h.harness.go(id, { review: 'off' });
    assert.equal(status(), 'NEEDS_ME');
    const head = h.git('rev-parse', 'HEAD');

    flags.hold = true;
    const steering = h.harness.steer(id, 'start over');
    await waitUntil(() => flags.waiting);
    applying = h.harness.apply(id).then((r) => `ok:${r.ok} ${r.run.status}`, (e) => e.message);
    assert.equal(await Promise.race([applying, delay(200).then(() => 'pending')]), 'Run is still in progress.');
    assert.equal(status(), 'PLANNING');

    planner.open();
    const pivot = await steering;
    await pivot.ready;
    assert.equal(status(), 'AWAITING_GO', 'the restarted run was closed before its new plan');
    assert.equal(h.workers.length, 1);
    assert.equal(h.git('rev-parse', 'HEAD'), head, 'apply committed something');
    assert.deepEqual(h.checkout(), clean);
  } finally {
    planner.open();
    await applying; // a waiting Apply must settle before its files are removed
    await h.cleanup();
  }
});

test('a pivot made on another branch keeps the first base, so Apply brings in nothing unpreviewed', T, async () => {
  const h = await setup();
  try {
    h.ctl.hold = false;
    const ack = h.harness.dispatch({ goal: 'Implement one file', projectSlug: 'check', forcePlanCard: false, worker: 'claude', source: 'mac' });
    await ack.ready;
    const id = ack.run_id;
    const status = () => h.harness.getRun(id).status;
    assert.equal(status(), 'NEEDS_ME');
    const base = h.git('rev-parse', 'main');
    const filesOn = (ref) => h.git('ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean).sort();

    // The user switches to a branch with its own commit and says "start over" there.
    h.git('checkout', '-q', '-b', 'feature');
    await fsp.writeFile(path.join(h.repo, 'feature.txt'), 'feature\n');
    h.git('add', 'feature.txt');
    h.git('commit', '-qm', 'feature work');
    const pivot = await h.harness.steer(id, 'start over');
    assert.equal(pivot.kind, 'major_pivot');
    await pivot.ready;
    await waitUntil(() => ['NEEDS_ME', 'FAILED'].includes(status()));
    assert.equal(status(), 'NEEDS_ME');
    assert.deepEqual(h.harness.getPreview(id).preview.files.map((f) => f.file), ['replacement.txt']);

    // Back on main, Apply lands only what Preview showed.
    h.git('checkout', '-q', 'main');
    const applied = await h.harness.apply(id);
    assert.equal(applied.ok, true);
    assert.deepEqual(filesOn('main'), ['replacement.txt', 'seed.txt'], 'main picked up commits Preview never showed');
    assert.equal(h.git('rev-parse', 'main~1'), base);
    assert.deepEqual(filesOn('feature'), ['feature.txt', 'seed.txt']);
    assert.deepEqual(h.checkout(), { dirty: [], files: ['replacement.txt', 'seed.txt'] });
    assert.deepEqual(h.worktrees(), ['.']);
  } finally {
    await h.cleanup();
  }
});

test('direct mode still runs in the project folder', T, async () => {
  const h = await setup({ worktreeMode: 'direct' });
  try {
    const ack = h.dispatch();
    await waitUntil(() => h.workers.length === 1);
    assert.equal(h.workers[0].cwd, h.repo);
    h.workers[0].open();
    await ack.ready;
    assert.equal(h.harness.getRun(ack.run_id).status, 'NEEDS_ME');
    assert.deepEqual(h.worktrees(), ['.']);
  } finally {
    await h.cleanup();
  }
});
