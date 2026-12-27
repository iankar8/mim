// A "start over" steer re-plans in the background: Cancel stays live while the
// new worker runs, and late planner or worker results can't revive the run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarness } from '../home/harness.mjs';
import { phoneChannel, seal, open } from '../home/phone.mjs';

delete process.env.TYPESAFE_API_KEY;
delete process.env.OPENAI_API_KEY;

const T = { timeout: 15000 };

function gate() {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
}

async function waitUntil(f, ms = 4000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await delay(2);
  }
}

// 'pending' if p hasn't settled within ms.
const within = (p, ms) =>
  Promise.race([p.then(() => 'settled', () => 'settled'), delay(ms).then(() => 'pending')]);

// Workers are held until released, unless hold is false. `jev` answers the
// planner/classifier by question key; without it the offline heuristics run.
async function setup({ jev = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mim-steer-cancel-'));
  const workers = [];
  const events = [];
  const ctl = { hold: true };
  const harness = createHarness({
    dir,
    adapters: { claude: {} },
    skillDirs: [],
    isOnAcPower: async () => false,
    getSecret: (k) => (jev && k === 'typesafe_api_key' ? 'test-key' : null),
    fetchImpl: async (_url, init) => {
      if (!jev) throw new Error('No network');
      const body = JSON.parse(init.body);
      const answers = await jev(Object.keys(body.questions || {}));
      return { ok: true, status: 200, json: async () => ({ answers }) };
    },
    onEvent: (ev) => events.push(ev),
    executeWorker: async (_id, packet) => {
      const w = { n: workers.length + 1, goal: packet.goal, ...gate() };
      workers.push(w);
      if (ctl.hold) await w.promise;
      return { status: 'ok', summary_bullets: [`worker ${w.n}`] };
    },
  });
  const cleanup = async () => {
    for (const w of workers) w.open();
    await harness.stop();
    await fsp.rm(dir, { recursive: true, force: true });
  };
  return { harness, workers, events, ctl, cleanup, status: (id) => harness.getRun(id).status };
}

// Direct run whose first worker has finished.
async function finishedDirectRun(h) {
  const ack = h.harness.dispatch({ goal: 'Draft notes', forcePlanCard: false, source: 'phone' });
  await waitUntil(() => h.workers.length === 1);
  h.workers[0].open();
  await ack.ready;
  assert.equal(h.status(ack.run_id), 'NEEDS_ME');
  return ack.run_id;
}

test('pivot steer returns before the new worker finishes, and cancel sticks', T, async () => {
  const h = await setup();
  try {
    const id = await finishedDirectRun(h);
    const steering = h.harness.steer(id, 'start over');
    await waitUntil(() => h.workers.length === 2);
    assert.equal(await within(steering, 300), 'settled', 'steer waited for the new worker');
    const ack = await steering;
    assert.equal(ack.kind, 'major_pivot');
    assert.equal(ack.run.status, 'PLANNING');
    assert.equal(JSON.parse(JSON.stringify(ack)).ready, undefined, 'ready stays out of replies');

    const cancelled = await h.harness.cancel(id);
    assert.equal(cancelled.run.status, 'CANCELLED');
    const deliverables = h.events.filter((e) => e.type === 'run.deliverable').length;
    h.workers[1].open();
    await ack.ready;
    await delay(10);
    assert.equal(h.status(id), 'CANCELLED');
    assert.equal(h.events.filter((e) => e.type === 'run.deliverable').length, deliverables);
  } finally {
    await h.cleanup();
  }
});

test('a late result from the pre-pivot worker does not overwrite the new attempt', T, async () => {
  const h = await setup();
  try {
    const run = h.harness.dispatch({ goal: 'Draft notes', forcePlanCard: false, source: 'phone' });
    await waitUntil(() => h.workers.length === 1);
    assert.equal(h.status(run.run_id), 'RUNNING');
    const steering = h.harness.steer(run.run_id, 'start over');
    await waitUntil(() => h.workers.length === 2);
    assert.match(h.workers[1].goal, /Pivot: start over/);

    h.workers[0].open(); // old worker answers late
    await run.ready;
    await delay(10);
    assert.equal(h.status(run.run_id), 'RUNNING');
    assert.equal(h.events.filter((e) => e.type === 'run.deliverable').length, 0);

    h.workers[1].open();
    await (await steering).ready;
    const final = h.harness.getRun(run.run_id);
    assert.equal(final.status, 'NEEDS_ME');
    assert.equal(final.summary_note, 'worker 2');
    assert.equal(h.events.filter((e) => e.type === 'run.deliverable').length, 1);
  } finally {
    await h.cleanup();
  }
});

test('a late planner result after cancel does not restart the run', T, async () => {
  const planner = gate();
  const flags = { holdPlanner: false, plannerWaiting: false };
  const h = await setup({
    jev: async (keys) => {
      if (keys.includes('kind')) return { kind: { choice: 'major_pivot' } };
      if (keys.includes('mutates_or_multistep')) {
        if (flags.holdPlanner) {
          flags.plannerWaiting = true;
          await planner.promise;
        }
        return { mutates_or_multistep: { noul: 0.1 } };
      }
      return {};
    },
  });
  try {
    h.ctl.hold = false;
    const run = h.harness.dispatch({ goal: 'Draft notes', projectSlug: 'demo', worker: 'claude', forcePlanCard: false });
    await run.ready;
    assert.equal(h.status(run.run_id), 'NEEDS_ME');
    assert.equal(h.workers.length, 1);

    flags.holdPlanner = true;
    const steering = h.harness.steer(run.run_id, 'rewrite it');
    await waitUntil(() => flags.plannerWaiting);
    await h.harness.cancel(run.run_id);
    planner.open();
    await (await steering).ready;
    await delay(10);
    assert.equal(h.workers.length, 1, 'no second runner call');
    assert.equal(h.status(run.run_id), 'CANCELLED');
  } finally {
    planner.open();
    await h.cleanup();
  }
});

test('cancel during steer classification leaves the run cancelled', T, async () => {
  const classify = gate();
  const flags = { hold: false, waiting: false };
  const h = await setup({
    jev: async (keys) => {
      if (keys.includes('kind')) {
        if (flags.hold) {
          flags.waiting = true;
          await classify.promise;
        }
        return { kind: { choice: 'major_pivot' } };
      }
      return {};
    },
  });
  try {
    h.ctl.hold = false;
    const id = await finishedDirectRun(h);
    flags.hold = true;
    const steering = h.harness.steer(id, 'rewrite it');
    await waitUntil(() => flags.waiting);
    await h.harness.cancel(id);
    classify.open();
    await (await steering).ready;
    await delay(10);
    assert.equal(h.status(id), 'CANCELLED');
    assert.equal(h.workers.length, 1);
  } finally {
    classify.open();
    await h.cleanup();
  }
});

// Plan-card run whose re-plan is held at the Plan Card gate.
async function heldPivot() {
  const planner = gate();
  const flags = { holdPlanner: false, plannerWaiting: false };
  const h = await setup({
    jev: async (keys) => {
      if (keys.includes('kind')) return { kind: { choice: 'major_pivot' } };
      if (keys.includes('mutates_or_multistep')) {
        if (flags.holdPlanner) {
          flags.plannerWaiting = true;
          await planner.promise;
        }
        return { mutates_or_multistep: { noul: 0.9 } };
      }
      return {};
    },
  });
  h.ctl.hold = false;
  const run = h.harness.dispatch({ goal: 'Draft notes', projectSlug: 'demo', worker: 'claude' });
  await run.ready;
  assert.equal(h.status(run.run_id), 'AWAITING_GO');
  await h.harness.go(run.run_id, { review: 'off' });
  assert.equal(h.status(run.run_id), 'NEEDS_ME');
  flags.holdPlanner = true;
  const steering = h.harness.steer(run.run_id, 'start over');
  await waitUntil(() => flags.plannerWaiting);
  return { h, id: run.run_id, planner, steering };
}

test('a go sent right after a pivot waits for the new plan', T, async () => {
  const { h, id, planner, steering } = await heldPivot();
  try {
    const going = h.harness.go(id, { review: 'off' });
    assert.equal(await within(going, 40), 'pending');
    assert.equal(h.workers.length, 1, 'go ran before the new plan existed');
    planner.open();
    const ran = await going;
    assert.equal(ran.status, 'NEEDS_ME');
    assert.equal(h.workers.length, 2);
    assert.match(h.workers[1].goal, /Pivot: start over/);
    const types = h.events.map((e) => e.type);
    assert.ok(types.lastIndexOf('run.plan_card') < types.lastIndexOf('run.deliverable'));
    await (await steering).ready;
  } finally {
    planner.open();
    await h.cleanup();
  }
});

test('an apply sent while a pivot re-plans is refused at once and the new plan stays open', T, async () => {
  const { h, id, planner, steering } = await heldPivot();
  let applying;
  try {
    applying = h.harness.apply(id).then(() => 'applied', (e) => e.message);
    assert.equal(await Promise.race([applying, delay(40).then(() => 'pending')]), 'Run is still in progress.');
    assert.equal(h.status(id), 'PLANNING');
    const cards = () => h.events.filter((e) => e.type === 'run.plan_card').length;
    const before = cards();
    planner.open();
    await (await steering).ready;
    assert.equal(h.status(id), 'AWAITING_GO', 'the restarted run was closed before its new plan');
    assert.equal(cards(), before + 1, 'no new Plan Card');
    assert.ok(!h.events.some((e) => e.applied), 'apply closed the restarted run');
  } finally {
    planner.open();
    await applying; // a waiting Apply must settle before its files are removed
    await h.cleanup();
  }
});

test('an apply after a direct pivot is refused once the new worker starts', T, async () => {
  const h = await setup();
  try {
    const id = await finishedDirectRun(h);
    const steering = h.harness.steer(id, 'start over');
    assert.equal(await within(steering, 300), 'settled', 'steer waited for the new worker');
    const ack = await steering;
    // Refused while the new plan is prepared, and again once its worker runs.
    await assert.rejects(h.harness.apply(id), /still in progress/);
    assert.notEqual(h.status(id), 'DONE');
    await waitUntil(() => h.workers.length === 2);
    await assert.rejects(h.harness.apply(id), /still in progress/);
    assert.equal(h.status(id), 'RUNNING');
    h.workers[1].open();
    await ack.ready;
    assert.equal(h.status(id), 'NEEDS_ME');
  } finally {
    await h.cleanup();
  }
});

test('a tactical steer still injects live without a new attempt', T, async () => {
  const h = await setup();
  try {
    const run = h.harness.dispatch({ goal: 'Draft notes', forcePlanCard: false, source: 'phone' });
    await waitUntil(() => h.workers.length === 1);
    const st = await h.harness.steer(run.run_id, 'use tabs instead of tables');
    assert.equal(st.kind, 'tweak');
    assert.equal(st.run.status, 'RUNNING');
    assert.equal(st.ready, undefined);
    h.workers[0].open();
    await run.ready;
    const final = h.harness.getRun(run.run_id);
    assert.equal(final.status, 'NEEDS_ME');
    assert.equal(final.summary_note, 'worker 1');
    assert.equal(h.workers.length, 1);
    assert.deepEqual(final.steers.map((s) => s.kind), ['tweak']);
  } finally {
    await h.cleanup();
  }
});

// Same shape as the daemon's handlePhoneCommand for these commands.
function daemonLike(harness, seen) {
  return async (cmd, respond) => {
    const reply = (type, payload) => respond({ type, req_id: cmd.req_id || null, ...payload });
    seen.push({ type: cmd.type, at: performance.now() });
    try {
      if (cmd.type === 'cmd.go') return reply('run.status', { run: await harness.go(cmd.run_id, {}) });
      if (cmd.type === 'cmd.steer') return reply('run.steer', await harness.steer(cmd.run_id, cmd.nudge || ''));
      if (cmd.type === 'cmd.apply') return reply('run.applied', await harness.apply(cmd.run_id));
      if (cmd.type === 'cmd.cancel') return reply('run.status', await harness.cancel(cmd.run_id));
    } catch (e) {
      reply('cmd.error', { error: String(e.message || e).slice(0, 160) });
    }
  };
}

test('phone: cancel after "start over" reaches the harness while the new worker is held', T, async () => {
  const h = await setup();
  let channel;
  try {
    const id = await finishedDirectRun(h);
    const k = Buffer.alloc(32, 7).toString('base64url');
    let saved = { k, chan: 'local', after: 0 };
    let socket;
    const rows = [];
    const sent = [];
    const seen = [];
    const failures = [];
    const home = {
      st: { home_token: 'fixture' },
      api: async (p, body) => {
        if (p.startsWith('/v2/chan/put?')) sent.push(body);
        if (!p.startsWith('/v2/chan/get?')) return { ok: true };
        const after = Number(new URL(p, 'https://local.invalid').searchParams.get('after'));
        return { msgs: rows.filter((r) => r.seq > after).slice(0, 50) };
      },
    };
    channel = phoneChannel({
      relay: 'https://local.invalid', every: 60000, getHome: () => home, getRun: h.harness.getRun,
      held: () => [], decide: async () => [200], onCommand: daemonLike(h.harness, seen),
      store: { get: () => structuredClone(saved), set: (v) => (saved = structuredClone(v)), del: () => {} },
      connectWs: () => (socket = { close() {} }),
      log: (ev) => ev.outcome?.includes('error') && failures.push(ev.outcome),
    });
    const prepared = [];
    for (const [i, type] of ['cmd.steer', 'cmd.apply', 'cmd.cancel'].entries()) {
      prepared.push({ seq: i + 1, blob: await seal(k, { req_id: i + 1, type, run_id: id, nudge: 'start over' }) });
    }
    await waitUntil(() => socket);
    const deliver = (row) => {
      rows.push(row);
      return socket.onmessage({ data: JSON.stringify({ type: 'msg', ...row }) });
    };
    const frames = [deliver(prepared[0])];
    await waitUntil(() => h.workers.length === 2);
    // The new worker is now held. Apply and Cancel follow the steer in order.
    const start = performance.now();
    frames.push(deliver(prepared[1]), deliver(prepared[2]));
    await waitUntil(() => seen.some((s) => s.type === 'cmd.cancel'), 1000);
    const cancelMs = seen.find((s) => s.type === 'cmd.cancel').at - start;
    assert.ok(cancelMs < 500, `cancel took ${cancelMs} ms`);
    await waitUntil(() => h.status(id) === 'CANCELLED', 1000);
    assert.equal(h.workers.length, 2, 'the new worker started');
    h.workers[1].open();
    await Promise.all(frames);
    await delay(10);
    assert.equal(h.status(id), 'CANCELLED');
    assert.equal(h.events.some((e) => e.applied), false, 'apply ran while the new worker was active');
    const replies = new Map();
    for (const b of sent) {
      const o = await open(k, b.blob);
      replies.set(o.req_id, o);
    }
    assert.equal(replies.get(1).type, 'run.steer');
    assert.equal(replies.get(1).kind, 'major_pivot');
    assert.equal(replies.get(2).type, 'cmd.error');
    assert.match(replies.get(2).error, /still in progress/);
    assert.equal(replies.get(3).run.status, 'CANCELLED');
    const order = seen.map((s) => s.type).filter((t) => t !== 'cmd.apply');
    assert.deepEqual(order, ['cmd.steer', 'cmd.cancel']);
    assert.deepEqual(failures, []);
    assert.equal(saved.after, 3);
  } finally {
    channel?.stop();
    await h.cleanup();
  }
});
