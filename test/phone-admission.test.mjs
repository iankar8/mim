// Real run files, an in-memory channel and no external workers or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHarness } from '../home/harness.mjs';
import { phoneChannel, seal, open } from '../home/phone.mjs';

const key = Buffer.alloc(32, 4).toString('base64url');
const runId = 'run_123456789a'; // pre-existing run without a phone receipt
const dispatch = { type: 'cmd.dispatch', req_id: 'same', goal: 'Make a note', direct: true };
const go = { type: 'cmd.go', run_id: runId, req_id: 'go' };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'phone-admission-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'harness-runs');
  const file = id => path.join(folder, id + '.json');
  const f = {
    folder, file, rows: [], replies: [], tasks: [], workers: 0, saved: { k: key, chan: 'local', after: 0 },
    async append(cmd) {
      f.rows.push({ seq: f.rows.length + 1, blob: await seal(f.saved.k, cmd) });
    },
    async seed(status = 'AWAITING_GO') {
      await fs.mkdir(folder);
      await fs.writeFile(file(runId), JSON.stringify({
        id: runId, goal: 'Local', source: 'phone', project_slug: 'direct',
        builder: 'claude', status, worktree_mode: 'direct', steers: [],
        review_findings: [], silent_loops: 0, updated_at: 1,
      }));
    },
    start(options = {}) {
      const h = createHarness({
        dir, adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
        fetchImpl: async () => { throw Error('offline'); },
        ...options,
        executeWorker: async (_, packet) => {
          f.workers++;
          f.steers = packet.live_steers;
          await f.worker?.promise;
          return { status: 'ok', summary_bullets: ['local'] };
        },
      });
      const home = {
        async api(p, b) {
          if (p.startsWith('/v2/chan/get')) {
            const after = Number(new URL(p, 'https://local.invalid').searchParams.get('after'));
            return { msgs: f.rows.filter(row => row.seq > after) };
          }
          if (p.startsWith('/v2/chan/put')) {
            f.replies.push(await open(f.saved.k, b.blob));
            await f.onReply?.();
          }
          return { ok: true };
        },
      };
      const ch = phoneChannel({
        relay: 'https://local.invalid', getHome: () => home, held: () => [], getRun: h.getRun,
        every: 60000, store: {
          get: () => structuredClone(f.saved),
          set: value => { f.saved = structuredClone(value); },
          del: () => { f.saved = null; },
        },
        async onCommand(cmd, reply, action) {
          try {
            f.entered?.resolve();
            if (cmd.type === 'cmd.snapshot') return reply({ type: 'project.snapshot' });
            if (cmd.type === 'cmd.dispatch') {
              const ack = await h.dispatchPhone({ goal: cmd.goal, forcePlanCard: false }, action);
              f.ready = ack.ready;
              f.tasks.push(ack.ready);
              return reply({ type: 'run.ack', run_id: ack.run_id, status: ack.status });
            }
            if (cmd.type === 'cmd.request_preview') {
              await h.ensurePhoneRun(cmd.run_id, action);
              return reply(h.getPreview(cmd.run_id));
            }
            if (cmd.type !== 'cmd.go') {
              const result = await h.mutatePhoneRun(cmd, action);
              if (result.ready) f.tasks.push(result.ready);
              return reply(result);
            }
            const run = await h.goPhone(cmd.run_id, { review: 'off' }, action);
            return reply({ type: 'run.status', run });
          } catch (err) {
            if (err.code === 'PHONE_STORAGE') throw err;
            return reply({ type: 'cmd.error', error: err.message });
          }
        },
      });
      t.after(async () => { ch.stop(); await h.stop(); });
      return { ch, h };
    },
  };
  return f;
}

test('finished dispatch replays its run ID after interruption during ack, even before startup scan', async t => {
  const f = await fixture(t);
  await f.append(dispatch);
  const first = f.start();
  f.onReply = async () => { await f.ready; first.ch.stop(); };
  await first.ch.tick();
  assert.equal(f.saved.after, 0);
  assert.equal(f.workers, 1);
  f.onReply = null;
  const scan = Promise.withResolvers();
  const readdir = fs.readdir;
  const mock = t.mock.method(fs, 'readdir', async (...args) => {
    if (args[0] === f.folder) await scan.promise;
    return readdir(...args);
  });
  const next = f.start();
  try {
    await next.ch.tick();
    assert.equal(f.saved.after, 1);
    assert.equal(f.replies[1].run_id, f.replies[0].run_id);
    assert.equal(f.replies[1].status, 'NEEDS_ME');
    assert.equal(f.workers, 1);
  } finally { mock.mock.restore(); scan.resolve(); }

  await next.ch.enroll();
  // The old sealed row cannot authenticate with the new key.
  await f.append(dispatch);
  await next.ch.tick();
  await f.ready;
  assert.equal(f.workers, 2);
  assert.equal(f.replies.length, 3);
  assert.notEqual(f.replies[2].run_id, f.replies[0].run_id);
});

test('a failed reservation does not acknowledge, advance or launch, then retries', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.folder, 'blocked');
  await f.append(dispatch);
  const { ch } = f.start();
  await ch.tick();
  assert.deepEqual([f.saved.after, f.replies.length, f.workers], [0, 0, 0]);
  await fs.unlink(f.folder);
  await ch.tick();
  await f.ready;
  assert.deepEqual([f.saved.after, f.replies.length, f.workers], [1, 1, 1]);
});

test('two listeners cannot claim the same dispatch', async t => {
  const f = await fixture(t);
  await f.append(dispatch);
  const one = f.start(), two = f.start();
  await Promise.all([one.ch.tick(), two.ch.tick()]);
  await Promise.all(f.tasks);
  assert.equal(f.workers, 1);
  assert.equal(f.replies.length, 2);
  assert.equal(f.replies[0].run_id, f.replies[1].run_id);
  assert.equal((await fs.readdir(f.folder)).length, 1);
});

test('a failed write after the claim cannot launch a worker or erase the receipt', async t => {
  const f = await fixture(t);
  await f.append(dispatch);
  const { ch } = f.start();
  t.mock.method(fs, 'rename', async () => { throw Error('disk full'); });
  await ch.tick();
  assert.equal((await f.ready).status, 'FAILED');
  assert.equal(f.workers, 0);
  assert.equal(JSON.parse(await fs.readFile(f.file(f.replies[0].run_id))).status, 'PLANNING');
  f.saved = { k: key, chan: 'local', after: 0 };
  await f.start().ch.tick();
  assert.equal(f.replies[1].status, 'PAUSED');
  assert.equal(f.workers, 0);
});

test('Go waits for a successful run write, then lets cancellation through during execution', async t => {
  const f = await fixture(t);
  await f.seed();
  await f.append(go);
  const { ch, h } = f.start();
  const rename = fs.rename, blocked = Promise.withResolvers(), release = Promise.withResolvers();
  f.worker = Promise.withResolvers();
  const mock = t.mock.method(fs, 'rename', async (...args) => {
    blocked.resolve();
    await release.promise;
    return rename(...args);
  });
  try {
    const tick = ch.tick();
    await blocked.promise;
    await assert.rejects(h.go(runId), /still in progress/);
    assert.deepEqual([f.saved.after, f.workers], [0, 0]);
    release.resolve();
    await tick;
    assert.equal(f.saved.after, 1);
    assert.equal(JSON.parse(await fs.readFile(f.file(runId))).status, 'RUNNING');
    await f.append({ type: 'cmd.cancel', run_id: runId });
    await ch.tick();
    assert.equal(h.getRun(runId).status, 'CANCELLED');
    assert.equal(f.saved.after, 2);
  } finally { mock.mock.restore(); release.resolve(); f.worker.resolve(); }
});

test('Go retries on the next tick after storage fails and remembers the receipt across restart', async t => {
  const f = await fixture(t);
  await f.seed();
  await f.append(go);
  const { ch } = f.start();
  const mock = t.mock.method(fs, 'rename', async () => { throw Error('disk full'); });
  await ch.tick();
  assert.deepEqual([f.saved.after, f.workers], [0, 0]);
  mock.mock.restore();
  const replied = Promise.withResolvers();
  f.onReply = replied.resolve;
  await ch.tick();
  await replied.promise;
  assert.equal(f.replies[0].run.status, 'NEEDS_ME');
  assert.deepEqual([f.saved.after, f.workers], [1, 1]);
  f.saved = { k: key, chan: 'local', after: 0 };
  ch.stop();
  const replay = Promise.withResolvers();
  f.onReply = replay.resolve;
  await f.start().ch.tick();
  await replay.promise;
  assert.equal(f.workers, 1);
  assert.equal(f.replies[1].run.status, 'NEEDS_ME');
  assert.equal(f.replies[1].run.error, null);
});

for (const state of ['PLANNING', 'RUNNING', 'REVIEWING']) {
  test('old ' + state + ' records require inspection, never automatic replay', async t => {
    const f = await fixture(t);
    await f.seed(state);
    await f.append(go);
    const { h, ch } = f.start();
    await ch.tick();
    assert.equal(h.getRun(runId).status, 'PAUSED');
    assert.match(h.getRun(runId).error, /Check the work/);
    await assert.rejects(h.apply(runId), /Check the work/);
    assert.equal(f.workers, 0);
    assert.equal(f.saved.after, 1);
  });
}

test('unreadable receipt is left intact with the cursor pending', async t => {
  const f = await fixture(t);
  await f.append(dispatch);
  const one = f.start();
  await one.ch.tick();
  await f.ready;
  one.ch.stop();
  const file = f.file(f.replies[0].run_id);
  await fs.writeFile(file, '{');
  f.saved = { k: key, chan: 'local', after: 0 };
  await f.start().ch.tick();
  assert.equal(await fs.readFile(file, 'utf8'), '{');
  assert.deepEqual([f.saved.after, f.workers, f.replies.length], [0, 1, 1]);
});

test('revocation during a claim prevents dispatch and any reply to the new pairing', async t => {
  const f = await fixture(t);
  await f.append(dispatch);
  const { ch } = f.start();
  const link = fs.link;
  t.mock.method(fs, 'link', async (...args) => {
    await link(...args);
    await ch.enroll();
  });
  await ch.tick();
  assert.notEqual(f.saved.k, key);
  assert.deepEqual([f.saved.after, f.workers, f.replies.length], [0, 0, 0]);
});

test('early Go rejection releases the reader and an older accepted Go stays known', async t => {
  const f = await fixture(t);
  await f.seed();
  const { ch } = f.start();
  for (const cmd of [{ ...go, run_id: 'missing' }, go, go]) {
    await f.append(cmd);
    const replied = Promise.withResolvers();
    f.onReply = replied.resolve;
    await ch.tick();
    await replied.promise;
  }
  assert.equal(f.replies[0].type, 'cmd.error');
  assert.deepEqual([f.workers, f.saved.after], [2, 3]);
  ch.stop();
  f.saved = { k: key, chan: 'local', after: 1 };
  const next = f.start();
  await next.ch.tick();
  assert.deepEqual([f.workers, f.saved.after], [2, 3]);
});

test('automatic dispatch cannot start a second worker while its plan is saving', async t => {
  const f = await fixture(t);
  const { h } = f.start();
  const rename = fs.rename, release = Promise.withResolvers();
  t.mock.method(fs, 'rename', async (...args) => { await release.promise; return rename(...args); });
  const action = { digest: key, active: () => true };
  const ack = await h.dispatchPhone({ goal: 'Direct', forcePlanCard: false }, action);
  try {
    await assert.rejects(h.apply(ack.run_id), /still in progress/);
    await assert.rejects(h.go(ack.run_id), /still in progress/);
    await assert.rejects(h.goPhone(ack.run_id, {}, action), /still in progress/);
  } finally { release.resolve(); }
  await ack.ready;
  assert.equal(f.workers, 1);
});

for (const phase of ['load', 'save']) {
  test('revoking during Go ' + phase + ' prevents a worker or reply crossing pairings', async t => {
    const f = await fixture(t);
    await f.seed();
    await f.append(go);
    const method = phase === 'load' ? 'readFile' : 'rename';
    f.entered = Promise.withResolvers();
    const original = fs[method], entered = Promise.withResolvers(), release = Promise.withResolvers();
    t.mock.method(fs, method, async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    const { ch } = f.start();
    const tick = ch.tick();
    await Promise.all([entered.promise, f.entered.promise]);
    try { await ch.enroll(); } finally { release.resolve(); }
    await tick;
    assert.notEqual(f.saved.k, key);
    assert.deepEqual([f.saved.after, f.workers, f.replies.length], [0, 0, 0]);
  });
}

test('Go can load a previously missed record after a startup read failure', async t => {
  const f = await fixture(t);
  await f.seed();
  await f.append(go);
  const mock = t.mock.method(fs, 'readdir', async () => { throw Error('temporary storage error'); });
  const { ch } = f.start();
  mock.mock.restore();
  const replied = Promise.withResolvers();
  f.onReply = replied.resolve;
  await ch.tick();
  await replied.promise;
  assert.equal(f.replies[0].run.status, 'NEEDS_ME');
  assert.equal(f.workers, 1);
});

for (const error of [false, true]) {
  test('cancel survives a late review ' + (error ? 'error' : 'bug report'), async t => {
    const f = await fixture(t);
    await f.seed();
    const record = JSON.parse(await fs.readFile(f.file(runId)));
    record.reviewer = 'codex';
    record.max_silent_loops = 2;
    await fs.writeFile(f.file(runId), JSON.stringify(record));
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const calls = [];
    const h = createHarness({
      dir: path.dirname(f.folder), adapters: { claude: {}, codex: {} },
      skillDirs: [], isOnAcPower: async () => false, fetchImpl: async () => { throw Error('offline'); },
      executeWorker: async (_, __, { role }) => {
        calls.push(role);
        if (role === 'builder') return { status: 'ok', summary_bullets: ['built'] };
        entered.resolve();
        await release.promise;
        if (error) throw Error('worker exited');
        return { findings: ['bug'] };
      },
    });
    t.after(() => h.stop());
    const work = h.goPhone(runId, { review: 'auto' }, { digest: key, active: () => true });
    await entered.promise;
    try {
      await assert.rejects(h.steer(runId, 'start over'), /Cannot restart/);
      await h.cancel(runId);
    } finally { release.resolve(); }
    assert.equal((await work).status, 'CANCELLED');
    assert.deepEqual(calls, ['builder', 'reviewer']);
    assert.equal(JSON.parse(await fs.readFile(f.file(runId))).status, 'CANCELLED');
  });
}

for (const queue of ['sleep', 'folder']) {
  for (const fail of [true, false]) {
    test(queue + ' wake waits for queued Go to ' + (fail ? 'fail and retry' : 'commit'), async t => {
      const f = await fixture(t);
      await f.seed();
      const first = 'run_0000000001';
      if (queue === 'folder') {
        const run = JSON.parse(await fs.readFile(f.file(runId)));
        run.cwd = path.dirname(f.folder);
        await fs.writeFile(f.file(runId), JSON.stringify(run));
        await fs.writeFile(f.file(first), JSON.stringify({ ...run, id: first }));
      }
      await f.append(go);
      const { h, ch } = f.start();
      if (queue === 'sleep') h.setHostAwake(false);
      let running;
      if (queue === 'folder') {
        f.worker = Promise.withResolvers();
        const action = { digest: key, active: () => true };
        running = h.goPhone(first, { review: 'off' }, action);
        await action.started;
      }
      const rename = fs.rename, blocked = Promise.withResolvers(), release = Promise.withResolvers();
      let held = false;
      const mock = t.mock.method(fs, 'rename', async (temp, dest) => {
        if (dest === f.file(runId) && !held) {
          held = true;
          blocked.resolve();
          await release.promise;
          if (fail) throw Error('disk full');
        }
        return rename(temp, dest);
      });
      const done = Promise.withResolvers();
      f.onReply = done.resolve;
      try {
        const tick = ch.tick();
        await blocked.promise;
        if (queue === 'sleep') h.setHostAwake(true);
        else { f.worker.resolve(); await running; }
        assert.equal(h.getRun(runId).status, queue === 'sleep' ? 'WAITING_FOR_MAC' : 'PAUSED');
        release.resolve();
        await tick;
        if (fail) {
          assert.equal(f.saved.after, 0);
          assert.equal(f.workers, queue === 'sleep' ? 0 : 1);
          await ch.tick();
        }
        await done.promise;
        assert.equal(f.saved.after, 1);
        assert.equal(f.workers, queue === 'sleep' ? 1 : 2);
        const stored = JSON.parse(await fs.readFile(f.file(runId)));
        assert.equal(stored.phone_go.length, 1);
        assert.equal(stored.status, 'NEEDS_ME');
      } finally {
        mock.mock.restore();
        release.resolve();
        f.worker?.resolve();
      }
    });
  }
}

for (const [op, initial, status, workers] of [
  ['cancel', 'PAUSED', 'CANCELLED', 0],
  ['steer', 'AWAITING_GO', 'NEEDS_ME', 1],
  ['apply', 'NEEDS_ME', 'DONE', 0],
  ['apply', 'AWAITING_GO', 'NEEDS_ME', 1],
  ['request_preview', 'AWAITING_GO', 'NEEDS_ME', 1],
]) {
  test(op + ' ahead of Go survives an incomplete startup scan and a failed first read from ' + initial, async t => {
    const f = await fixture(t);
    await f.seed(initial);
    await f.append({ type: 'cmd.' + op, run_id: runId, nudge: 'Use blue only' });
    await f.append(go);
    const scan = Promise.withResolvers(), replies = Promise.withResolvers();
    const reading = Promise.withResolvers(), scanned = Promise.withResolvers();
    const stale = await fs.readFile(f.file(runId), 'utf8');
    const read = fs.readFile;
    // Hold the scan's original snapshot past the retry. Its next file tells
    // us exactly when the scan has processed that old version.
    t.mock.method(fs, 'readdir', async () => [runId + '.json', 'next.json']);
    let reads = 0;
    t.mock.method(fs, 'readFile', async (file, ...args) => {
      if (file === f.file('next')) { scanned.resolve(); return '{}'; }
      if (file === f.file(runId)) {
        if (++reads === 1) { reading.resolve(); await scan.promise; return stale; }
        if (reads === 2) throw Error('storage offline');
      }
      return read(file, ...args);
    });
    const { ch, h } = f.start();
    try {
      await reading.promise;
      await ch.tick();
      assert.deepEqual([f.saved.after, f.replies.length, f.workers], [0, 0, 0]);
      f.onReply = () => { if (f.replies.length === 2) replies.resolve(); };
      await ch.tick();
      await replies.promise;
      scan.resolve();
      await scanned.promise;
      if (op === 'apply' && initial === 'AWAITING_GO') {
        // An early Apply must be refused without swallowing the queued Go.
        assert.equal(f.replies[0].type, 'cmd.error');
        assert.match(f.replies[0].error, /no completed result/);
      } else {
        assert.equal(f.replies[0].ok, true);
      }
      assert.equal(f.replies[1].type, 'run.status');
      assert.equal(f.replies[1].run.status, status);
      assert.equal(f.saved.after, 2);
      assert.equal(f.workers, workers);
      assert.equal(h.getRun(runId).status, status);
      const stored = JSON.parse(await fs.readFile(f.file(runId)));
      assert.equal(stored.status, status);
      if (op === 'apply') {
        assert.equal(!!stored.applied_at, initial === 'NEEDS_ME');
        assert.equal(stored.phone_go?.length ?? 0, workers);
      }
      if (op === 'steer') assert.deepEqual(f.steers, ['Use blue only']);
    } finally { scan.resolve(); }
  });
}

for (const phase of ['cancel', 'final save']) {
  test('a folder stays exclusive through ' + phase + ' until the prior attempt settles', async t => {
    const f = await fixture(t);
    await f.seed();
    const other = 'run_0000000002';
    const record = JSON.parse(await fs.readFile(f.file(runId)));
    const dir = path.dirname(f.folder);
    for (const id of [runId, other]) await fs.writeFile(f.file(id), JSON.stringify({ ...record, id, cwd: dir }));
    const held = Promise.withResolvers(), release = Promise.withResolvers(), drained = Promise.withResolvers();
    const calls = [];
    const h = createHarness({
      dir, adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
      executeWorker: async (_, packet) => {
        calls.push(packet.run_id);
        if (phase === 'cancel' && packet.run_id === runId) { held.resolve(); await release.promise; }
        return { status: 'ok', summary_bullets: ['done'] };
      },
      onEvent: e => { if (e.type === 'run.deliverable' && e.run.id === other) drained.resolve(); },
    });
    t.after(() => h.stop());
    const rename = fs.rename;
    if (phase === 'final save') t.mock.method(fs, 'rename', async (temp, dest) => {
      if (dest === f.file(runId) && JSON.parse(await fs.readFile(temp)).status === 'NEEDS_ME') {
        held.resolve();
        await release.promise;
      }
      return rename(temp, dest);
    });
    const action = () => ({ digest: key, active: () => true });
    const first = h.goPhone(runId, { review: 'off' }, action());
    await held.promise;
    try {
      if (phase === 'cancel') assert.equal((await h.cancel(runId)).run.status, 'CANCELLED');
      else {
        await assert.rejects(h.go(runId), /still in progress/);
        await assert.rejects(h.apply(runId), /still in progress/);
      }
      const queued = await h.goPhone(other, { review: 'off' }, action());
      assert.equal(queued.status, 'PAUSED');
      assert.deepEqual(calls, [runId]);
    } finally { release.resolve(); }
    await first;
    await drained.promise;
    assert.deepEqual(calls, [runId, other]);
  });
}

for (const cancelMiddle of [false, true]) {
  test('same-folder waiters follow Go order despite reversed preload, cancel B=' + cancelMiddle, async t => {
    const f = await fixture(t);
    await f.seed();
    const dir = path.dirname(f.folder);
    const ids = ['run_0000000003', 'run_0000000002', runId];
    const record = JSON.parse(await fs.readFile(f.file(runId)));
    for (const id of ids) await fs.writeFile(f.file(id), JSON.stringify({ ...record, id, cwd: dir }));
    t.mock.method(fs, 'readdir', async () => []); // explicitly preload in reverse order below
    const release = Promise.withResolvers(), done = Promise.withResolvers(), calls = [];
    const h = createHarness({
      dir, adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
      executeWorker: async (_, packet) => {
        calls.push(packet.run_id);
        if (packet.run_id === ids[0]) await release.promise;
        return { status: 'ok', summary_bullets: ['done'] };
      },
      onEvent: e => { if (e.type === 'run.deliverable' && e.run.id === ids[2]) done.resolve(); },
    });
    t.after(() => h.stop());
    const action = () => ({ digest: key, active: () => true });
    for (const id of [...ids].reverse()) await h.ensurePhoneRun(id, action());
    const firstAction = action();
    const first = h.goPhone(ids[0], {}, firstAction);
    try {
      await firstAction.started;
      for (const id of ids.slice(1)) assert.equal((await h.goPhone(id, {}, action())).status, 'PAUSED');
      await assert.rejects(h.apply(ids[1]), /still in progress/);
      if (cancelMiddle) await h.cancel(ids[1]);
      await h.cancel(ids[0]);
      assert.deepEqual(calls, [ids[0]]);
    } finally { release.resolve(); }
    await first;
    await done.promise;
    assert.deepEqual(calls, cancelMiddle ? [ids[0], ids[2]] : ids);
    assert.equal(h.getRun(ids[1]).status, cancelMiddle ? 'CANCELLED' : 'NEEDS_ME');
  });
}

for (const mode of ['release asleep', 'all asleep', 'mixed with cancel']) {
  test('wake preserves admission order across ' + mode + ' with reversed preload', async t => {
    const f = await fixture(t);
    await f.seed();
    const dir = path.dirname(f.folder);
    const ids = ['run_0000000001', 'run_0000000002', 'run_0000000003', runId];
    const record = JSON.parse(await fs.readFile(f.file(runId)));
    for (const id of ids) await fs.writeFile(f.file(id), JSON.stringify({ ...record, id, cwd: dir }));
    t.mock.method(fs, 'readdir', async () => []);
    const release = Promise.withResolvers(), done = Promise.withResolvers(), calls = [];
    const h = createHarness({
      dir, adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
      executeWorker: async (_, packet) => {
        calls.push(packet.run_id);
        if (packet.run_id === ids[0]) await release.promise;
        return { status: 'ok', summary_bullets: ['done'] };
      },
      onEvent: e => { if (e.type === 'run.deliverable' && e.run.id === ids[3]) done.resolve(); },
    });
    t.after(() => h.stop());
    const action = () => ({ digest: key, active: () => true });
    for (const id of [...ids].reverse()) await h.ensurePhoneRun(id, action());
    if (mode === 'all asleep') h.setHostAwake(false);
    const start = action();
    const first = h.goPhone(ids[0], {}, start);
    try {
      await start.started;
      for (const id of ids.slice(1)) {
        if (mode === 'mixed with cancel' && id === ids[2]) h.setHostAwake(false);
        await h.goPhone(id, {}, action());
      }
      if (mode === 'mixed with cancel') await h.cancel(ids[1]);
      h.setHostAwake(false);
    } finally { release.resolve(); }
    await first;
    h.setHostAwake(true);
    await done.promise;
    assert.deepEqual(calls, mode === 'mixed with cancel' ? [ids[0], ids[2], ids[3]] : ids);
    for (const id of ids) assert.equal(h.getRun(id).queued_behind_run_id, null);
  });
}

for (const status of ['PAUSED', 'WAITING_FOR_MAC']) {
  test(status + ' reload clears stale ownership and requires a fresh Go', async t => {
    const f = await fixture(t);
    await f.seed(status);
    const file = f.file(runId);
    const old = JSON.parse(await fs.readFile(file));
    await fs.writeFile(file, JSON.stringify({ ...old, queued_behind_run_id: 'old', phone_go: [key] }));
    const { h } = f.start();
    const action = { digest: key, active: () => true };
    await h.ensurePhoneRun(runId, action);
    h.setHostAwake(true);
    assert.equal(h.getRun(runId).queued_behind_run_id, null);
    assert.match(h.getRun(runId).error, /Go/);
    await assert.rejects(h.apply(runId), /still in progress/);
    await h.goPhone(runId, {}, action);
    assert.equal(f.workers, 0);
    const run = await h.goPhone(runId, {}, { ...action, digest: Buffer.alloc(32, 6).toString('base64url') });
    assert.equal(run.status, 'NEEDS_ME');
    assert.equal(run.queued_behind_run_id, null);
    assert.equal(run.error, null);
    assert.equal(f.workers, 1);
  });
}

test('a failed Go retried during sleep clears its error, rejects Apply and runs once on wake', async t => {
  const f = await fixture(t);
  await f.seed();
  const done = Promise.withResolvers();
  const h = createHarness({
    dir: path.dirname(f.folder), adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
    executeWorker: async () => { f.workers++; return { status: 'ok', summary_bullets: ['done'] }; },
    onEvent: e => { if (e.type === 'run.deliverable') done.resolve(); },
  });
  t.after(() => h.stop());
  h.setHostAwake(false);
  const action = { digest: key, active: () => true };
  const mock = t.mock.method(fs, 'rename', async () => { throw Error('disk full'); });
  const first = h.goPhone(runId, {}, action);
  await Promise.all([
    assert.rejects(first, { code: 'PHONE_STORAGE' }),
    assert.rejects(action.started, { code: 'PHONE_STORAGE' }),
  ]);
  mock.mock.restore();
  const queued = await h.goPhone(runId, {}, action);
  assert.equal(queued.status, 'WAITING_FOR_MAC');
  assert.equal(queued.error, null);
  await assert.rejects(h.apply(runId), /still in progress/);
  h.setHostAwake(true);
  await done.promise;
  assert.equal(f.workers, 1);
  assert.equal(h.getRun(runId).status, 'NEEDS_ME');
  assert.equal(h.getRun(runId).error, null);
});

for (const op of ['cancel', 'steer', 'apply']) {
  for (const restart of [false, true]) {
    test(op + ' on a legacy run retries a failed receipt ' + (restart ? 'after restart' : 'in session'), async t => {
      const f = await fixture(t);
      await f.seed(op === 'apply' ? 'NEEDS_ME' : 'AWAITING_GO');
      await f.append({ type: 'cmd.' + op, run_id: runId, nudge: 'Use blue only' });
      let { ch } = f.start();
      const mock = t.mock.method(fs, 'rename', async () => { throw Error('volume full'); });
      await ch.tick();
      assert.deepEqual([f.saved.after, f.replies.length], [0, 0]);
      mock.mock.restore();
      if (restart) { ch.stop(); ch = f.start().ch; }
      f.onReply = () => ch.stop(); // new interruption after successful run write
      await ch.tick();
      assert.equal(f.saved.after, 0);
      assert.equal(f.replies[0].ok, true);
      const saved = JSON.parse(await fs.readFile(f.file(runId)));
      assert.equal(saved.phone_actions.length, 1);
      const next = f.start();
      const done = Promise.withResolvers();
      f.onReply = () => { if (f.replies.length === 3) done.resolve(); };
      await f.append(go);
      await next.ch.tick();
      await done.promise;
      assert.equal(f.saved.after, 2);
      assert.equal(f.replies[1].ok, true);
      assert.equal(f.workers, op === 'steer' ? 1 : 0);
      if (op === 'steer') assert.deepEqual(f.steers, ['Use blue only']);
      assert.equal(next.h.getRun(runId).status, { cancel: 'CANCELLED', apply: 'DONE', steer: 'NEEDS_ME' }[op]);
    });
  }
}

async function gitFixture(t, mode) {
  const f = await fixture(t);
  await f.seed();
  const dir = path.dirname(f.folder);
  const repo = path.join(dir, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  await fs.mkdir(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'fixture@example.invalid');
  if (mode !== 'empty') {
    await fs.writeFile(path.join(repo, 'seed'), 'first');
    git('add', 'seed');
    git('commit', '-qm', 'initial');
  }
  if (mode === 'blocked') git('branch', 'mim/' + runId);
  const file = f.file(runId);
  const record = JSON.parse(await fs.readFile(file));
  await fs.writeFile(file, JSON.stringify({ ...record, cwd: repo, worktree_mode: 'isolated' }));
  const h = createHarness({
    dir, adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
    executeWorker: async (_, packet) => {
      f.workers++;
      assert.notEqual(packet.cwd, repo);
      await fs.writeFile(path.join(packet.cwd, 'result'), 'once');
      return { status: 'ok', summary_bullets: ['done'] };
    },
  });
  t.after(() => h.stop());
  const action = { digest: key, active: () => true };
  const run = await h.goPhone(runId, { review: 'off' }, action);
  return { f, h, git, file, run, action };
}

for (const mode of ['empty', 'blocked']) {
  test('phone launch fails closed for ' + mode + ' Git worktree', async t => {
    const { f, h, git, run } = await gitFixture(t, mode);
    assert.equal(run.status, 'FAILED');
    assert.equal(f.workers, 0);
    assert.equal(git('status', '--porcelain'), '');
    const applied = await h.apply(runId).catch(() => ({ ok: false }));
    assert.equal(applied.ok, false);
    assert.equal(h.getRun(runId).status, 'FAILED');
  });
}

test('a failed DONE write after a real Git merge recovers without another merge', async t => {
  const { f, h, git, file, run, action } = await gitFixture(t, 'ready');
  assert.equal(run.status, 'NEEDS_ME');
  await assert.rejects(h.goPhone(runId, {}, { ...action, digest: Buffer.alloc(32, 7).toString('base64url') }), /worktree/);
  assert.equal(f.workers, 1);
  assert.equal(git('status', '--porcelain'), '');
  const apply = { type: 'cmd.apply', run_id: runId };
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (temp, dest) => {
    if (dest === file && JSON.parse(await fs.readFile(temp)).status === 'DONE') throw Error('full after merge');
    return rename(temp, dest);
  });
  await assert.rejects(h.mutatePhoneRun(apply, action), { code: 'PHONE_STORAGE' });
  mock.mock.restore();
  const receipt = JSON.parse(await fs.readFile(file));
  assert.equal(receipt.phone_apply.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('show', 'HEAD:result'), 'once');
  const history = git('reflog', '--format=%H');
  const next = f.start();
  assert.equal((await next.h.mutatePhoneRun(apply, action)).run.status, 'DONE');
  assert.equal((await f.start().h.mutatePhoneRun(apply, action)).run.status, 'DONE');
  assert.equal(git('reflog', '--format=%H'), history);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('status', '--porcelain'), '');
});

test('a restarted pivot keeps its exact instruction once while the planner is blocked', async t => {
  const f = await fixture(t);
  await f.seed();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const h = createHarness({
    dir: path.dirname(f.folder), adapters: { claude: {} }, skillDirs: [], isOnAcPower: async () => false,
    getSecret: name => name === 'typesafe_api_key' ? 'test-only' : null,
    fetchImpl: async (_, init) => {
      const questions = JSON.parse(init.body).questions;
      if (questions.mutates_or_multistep) { entered.resolve(); await release.promise; }
      return { ok: true, status: 200, json: async () => ({ answers: {
        kind: { choice: 'major_pivot' }, mutates_or_multistep: { noul: 0.95 },
      } }) };
    },
    executeWorker: async () => { f.workers++; return { status: 'ok' }; },
  });
  t.after(() => h.stop());
  const cmd = { type: 'cmd.steer', run_id: runId, nudge: 'Start over and use blue only' };
  const action = { digest: key, active: () => true };
  const pending = h.mutatePhoneRun(cmd, action);
  await entered.promise;
  try {
    const next = f.start();
    const replay = await next.h.mutatePhoneRun(cmd, action);
    assert.equal(replay.run.status, 'PAUSED');
    assert.equal(replay.run.goal, 'Local (Pivot: Start over and use blue only)');
    assert.deepEqual(replay.run.steers.map(s => s.nudge), [cmd.nudge]);
    assert.equal(f.workers, 0);
  } finally {
    await h.cancel(runId);
    release.resolve();
    await (await pending).ready;
  }
});

test('an interrupted Apply without confirmed Git ancestry requires inspection', async t => {
  const { f, h, git, file } = await gitFixture(t, 'ready');
  const apply = { type: 'cmd.apply', run_id: runId };
  const action = { digest: key, active: () => true };
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (temp, dest) => {
    await rename(temp, dest);
    if (dest === file && JSON.parse(await fs.readFile(dest)).phone_apply) action.active = () => false;
  });
  await assert.rejects(h.mutatePhoneRun(apply, action), /disconnected/);
  mock.mock.restore();
  const next = f.start();
  await assert.rejects(next.h.mutatePhoneRun(apply, { digest: key, active: () => true }), /Inspect/);
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(next.h.getRun(runId).status, 'NEEDS_ME');
});

test('first phone Cancel creates run storage while a new Mac plan is pending', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { h, ch } = f.start({
    getSecret: name => name === 'typesafe_api_key' ? 'test-only' : null,
    fetchImpl: async () => { entered.resolve(); await release.promise; throw Error('offline'); },
  });
  const ack = h.dispatch({ goal: 'Local' });
  await entered.promise;
  try {
    await assert.rejects(fs.stat(f.folder), { code: 'ENOENT' });
    await f.append({ type: 'cmd.cancel', run_id: ack.run_id });
    await f.append({ type: 'cmd.snapshot' });
    await ch.tick();
    assert.equal(f.saved.after, 2);
    assert.equal(f.replies[1].type, 'project.snapshot');
    assert.equal(JSON.parse(await fs.readFile(f.file(ack.run_id))).status, 'CANCELLED');
  } finally {
    release.resolve();
    await ack.ready;
  }
  assert.equal(h.getRun(ack.run_id).status, 'CANCELLED');
  assert.equal(f.workers, 0);
});

test('Apply after delivery does not wait for a slow optional notification', async t => {
  const f = await fixture(t);
  await f.seed();
  await fs.writeFile(path.join(path.dirname(f.folder), 'ntfy-topic'), 'fixture');
  const posted = Promise.withResolvers(), release = Promise.withResolvers();
  const { h } = f.start({
    fetchImpl: async url => {
      if (url === 'https://ntfy.sh/fixture') { posted.resolve(); await release.promise; }
      throw Error('offline');
    },
  });
  const action = { digest: key, active: () => true };
  const pending = h.goPhone(runId, { review: 'off' }, action);
  await posted.promise;
  try {
    assert.equal(h.getRun(runId).status, 'NEEDS_ME');
    const result = await h.mutatePhoneRun({ type: 'cmd.apply', run_id: runId }, action);
    assert.equal(result.run.status, 'DONE');
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal(h.getRun(runId).status, 'DONE');
});

test('a phone Cancel stays saved when the first Mac write finishes late', async t => {
  const f = await fixture(t);
  const { h, ch } = f.start();
  const blocked = Promise.withResolvers(), release = Promise.withResolvers();
  const write = fs.writeFile;
  const first = t.mock.method(fs, 'writeFile', async (...args) => {
    if (path.dirname(args[0]) === f.folder) {
      first.mock.restore();
      blocked.resolve();
      await release.promise;
    }
    return write(...args);
  });
  const ack = h.dispatch({ goal: 'Local', forcePlanCard: false });
  await blocked.promise;
  await f.append({ type: 'cmd.cancel', run_id: ack.run_id });
  f.entered = Promise.withResolvers();
  const tick = ch.tick();
  await f.entered.promise;
  const early = await Promise.race([tick.then(() => true), new Promise(resolve => setTimeout(resolve, 60, false))]);
  release.resolve();
  await Promise.all([tick, ack.ready]);
  assert.equal(early, false);
  const saved = JSON.parse(await fs.readFile(f.file(ack.run_id)));
  assert.equal(saved.status, 'CANCELLED');
  assert.equal(saved.phone_actions[0].kind, 'cancel');
  assert.deepEqual([f.saved.after, f.workers], [1, 0]);
});

test('an active Mac pivot is declined before the goal or worker changes', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { h } = f.start({ onEvent: e => { if (e.run?.status === 'RUNNING') entered.resolve(); } });
  f.worker = release;
  const ack = h.dispatch({ goal: 'Local', forcePlanCard: false });
  await entered.promise;
  try {
    await assert.rejects(h.steer(ack.run_id, 'start over'), /Cannot restart/);
    assert.equal(h.getRun(ack.run_id).status, 'RUNNING');
  } finally {
    release.resolve();
    await ack.ready;
  }
  const run = h.getRun(ack.run_id);
  assert.deepEqual([run.goal, run.steers, run.status, f.workers], ['Local', [], 'NEEDS_ME', 1]);
});

test('a phone pivot leaves the reader free for Cancel during its worker', async t => {
  const f = await fixture(t);
  await f.append(dispatch);
  const { h, ch } = f.start();
  await ch.tick();
  await f.ready;
  const id = f.replies[0].run_id;
  f.worker = Promise.withResolvers();
  await f.append({ type: 'cmd.steer', run_id: id, nudge: 'start over' });
  const tick = ch.tick();
  try {
    for (let i = 0; i < 100 && (f.workers < 2 || f.saved.after < 2); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual([f.workers, f.saved.after], [2, 2]);
    await f.append({ type: 'cmd.cancel', run_id: id });
    await ch.tick();
    assert.deepEqual([h.getRun(id).status, f.saved.after], ['CANCELLED', 3]);
  } finally {
    f.worker.resolve();
    await tick;
    await Promise.all(f.tasks);
  }
  assert.equal(h.getRun(id).status, 'CANCELLED');
});

for (const mode of ['running', 'asleep', 'pivot']) {
  test('Mac cancellation survives a failed phone admission write during ' + mode, async t => {
    const f = await fixture(t);
    await f.seed();
    const { h, ch } = f.start();
    if (mode === 'asleep') h.setHostAwake(false);
    await f.append(mode === 'pivot' ? { type: 'cmd.steer', run_id: runId, nudge: 'start over' } : go);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const mock = t.mock.method(fs, 'rename', async () => {
      mock.mock.restore();
      entered.resolve();
      await release.promise;
      throw Error('full');
    });
    const tick = ch.tick();
    await entered.promise;
    const cancelled = h.cancel(runId);
    release.resolve();
    await tick;
    assert.equal((await cancelled).run.status, 'CANCELLED');
    assert.equal(f.saved.after, 0);
    h.setHostAwake(true);
    await ch.tick();
    assert.deepEqual([f.saved.after, f.workers, h.getRun(runId).status], [1, 0, 'CANCELLED']);
    const saved = JSON.parse(await fs.readFile(f.file(runId)));
    assert.equal(saved.status, 'CANCELLED');
    assert.equal(saved.phone_actions?.length || 0, 0);
  });
}

for (const state of ['PLANNING', 'RUNNING', 'REVIEWING']) {
  test('manual Mac Go can recover a restored ' + state + ' run', async t => {
    const f = await fixture(t);
    await f.seed(state);
    const record = JSON.parse(await fs.readFile(f.file(runId)));
    await fs.writeFile(f.file(runId), JSON.stringify({ ...record, source: 'mac' }));
    const { h } = f.start();
    await h.ensurePhoneRun(runId, { active: () => true });
    assert.equal(h.getRun(runId).status, 'PAUSED');
    assert.match(h.getRun(runId).error, /Check the work/);
    h.setHostAwake(true);
    assert.equal(f.workers, 0);
    const run = await h.go(runId, { review: 'off' });
    assert.deepEqual([run.status, run.error, f.workers], ['NEEDS_ME', null, 1]);
  });
}

for (const mode of ['commit rejected', 'shadow missing', 'base changed', 'late edit', 'Mac cancel']) {
  test('phone Apply preserves work with ' + mode, async t => {
    const { h, git, file, action } = await gitFixture(t, 'ready');
    const { worktree: wt } = JSON.parse(await fs.readFile(file));
    const note = path.join(wt.worktreeDir, 'late.txt');
    if (mode === 'commit rejected') {
      await fs.writeFile(path.join(wt.repoDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      await fs.writeFile(note, 'keep this');
    }
    if (mode === 'shadow missing') await fs.rename(wt.worktreeDir, wt.worktreeDir + '-moved');
    const rename = fs.rename;
    let prepared = false, cancelled = false;
    t.mock.method(fs, 'rename', async (from, to) => {
      await rename(from, to);
      if (to !== file || prepared || !JSON.parse(await fs.readFile(to)).phone_apply) return;
      prepared = true;
      if (mode === 'base changed') git('switch', '-q', '-c', 'other');
      if (mode === 'late edit') await fs.writeFile(note, 'keep this');
      // Don't await another write from inside the writer.
      if (mode === 'Mac cancel') {
        const cancel = h.cancel(runId).then(() => true, () => false);
        cancelled = await Promise.race([cancel, new Promise(resolve => setTimeout(resolve, 100, true))]);
      }
    });
    const result = await h.mutatePhoneRun({ type: 'cmd.apply', run_id: runId }, action);
    if (mode === 'Mac cancel') {
      assert.equal(prepared, true);
      assert.equal(cancelled, false);
      assert.equal(result.ok, true);
      assert.equal(git('rev-list', '--count', 'HEAD'), '2');
      return;
    }
    if (mode === 'base changed' || mode === 'late edit') assert.equal(prepared, true);
    assert.equal(result.ok, false);
    assert.equal(h.getRun(runId).status, 'NEEDS_ME');
    assert.equal(git('rev-list', '--count', 'HEAD'), '1');
    assert.equal(git('rev-list', '--count', 'main'), '1');
    assert.equal(git('rev-list', '--count', wt.branch), '2');
    if (mode === 'late edit' || mode === 'commit rejected') assert.equal(await fs.readFile(note, 'utf8'), 'keep this');
  });
}

for (const [status, op] of [
  ['CANCELLED', 'apply'], ['AWAITING_GO', 'apply'], ['FAILED', 'apply'], ['DONE', 'cancel'],
]) {
  test('phone ' + op + ' cannot rewrite a ' + status + ' run', async t => {
    const f = await fixture(t);
    await f.seed(status);
    const { h, ch } = f.start();
    await f.append({ type: 'cmd.' + op, run_id: runId });
    await f.append({ type: 'cmd.snapshot' });
    await ch.tick();
    assert.deepEqual(f.replies.map(r => r.type), ['cmd.error', 'project.snapshot']);
    assert.equal(f.saved.after, 2);
    assert.equal(h.getRun(runId).status, status);
    assert.equal(JSON.parse(await fs.readFile(f.file(runId))).status, status);
    assert.equal(f.workers, 0);
  });
}

test('phone pivot keeps an existing worktree attached to the original goal', async t => {
  const f = await fixture(t);
  await f.seed('NEEDS_ME');
  const file = f.file(runId);
  const saved = JSON.parse(await fs.readFile(file));
  saved.worktree = { worktreeDir: path.join(f.folder, 'existing') };
  saved.preview = { rendered_doc: 'existing work' };
  await fs.writeFile(file, JSON.stringify(saved));
  const { h, ch } = f.start();
  await f.append({ type: 'cmd.steer', run_id: runId, nudge: 'start over' });
  await ch.tick();
  await Promise.all(f.tasks);
  assert.equal(f.replies[0].type, 'cmd.error');
  assert.equal(f.saved.after, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), saved);
  assert.equal(h.getRun(runId).goal, saved.goal);
  assert.equal(h.getRun(runId).result_text, 'existing work');
  assert.equal(f.workers, 0);
});
