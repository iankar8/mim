import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createRefresher } from '../app-ui/src/refresh.ts';

function fixture(t, options = {}) {
  t.mock.timers.enable({apis:['setTimeout']});
  const requests = [], applied = [], failures = [];
  const resource = createRefresher({
    ...options,
    load(signal) {
      return new Promise((resolve, reject) => requests.push({signal, resolve, reject}));
    },
    apply(value) { applied.push(value); },
    onFail() { failures.push(true); },
  });
  t.after(() => resource.close());
  return {
    resource, requests, applied, failures,
    tick: async ms => { t.mock.timers.tick(ms); await flush(); },
  };
}

test('a burst of 50 events causes one read per resource without postponing the first read', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  let statusCalls = 0;
  const status = createRefresher({load: async () => ++statusCalls, apply() {}});
  t.after(() => status.close());
  for (let i = 0; i < 50; i++) {
    resource.invalidate();
    status.invalidate();
    if (i === 25) await tick(3);
  }
  await tick(1);
  assert.equal(requests.length, 1);
  assert.equal(statusCalls, 1);
  for (let i = 0; i < 50; i++) {
    resource.invalidate();
    status.invalidate();
  }
  await tick(200);
  assert.equal(requests.length, 1);
  assert.equal(statusCalls, 2);
  requests[0].resolve('first');
  await flush();
  await tick(4);
  assert.equal(requests.length, 2);
  requests[1].resolve('latest');
  await flush();
  await tick(1000);
  assert.equal(requests.length, 2);
  assert.deepEqual(applied, ['first', 'latest']);
});

test('manual and fallback reads are immediate, cancel queued work and ignore late snapshots', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  resource.invalidate();
  const first = resource.run();
  assert.equal(requests.length, 1);
  resource.invalidate();
  const next = resource.run();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, false);
  requests[1].resolve('new');
  await next;
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve('old');
  await first;
  await tick(500);
  assert.equal(requests.length, 2);
  assert.deepEqual(applied, ['new']);
});

test('a dropped read gets one retry and a fresh event can recover after both attempts fail', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  resource.invalidate();
  await tick(4);
  requests[0].reject(Error('connection lost'));
  await flush();
  await tick(300);
  requests[1].resolve(undefined);
  await flush();
  await tick(45000);
  assert.equal(requests.length, 2);
  resource.invalidate();
  await tick(4);
  requests[2].resolve('recovered');
  await flush();
  assert.deepEqual(applied, ['recovered']);
});

for (const held of [1, 2]) {
  test(`a new event gets through ${held} stalled explicit reads before the next poll`, async t => {
    const {resource, requests, applied, tick} = fixture(t);
    for (let i = 0; i < held; i++) void resource.poll();
    await tick(100);
    resource.invalidate();
    await tick(500);
    assert.equal(requests.length, held + 1);
    assert.ok(requests.every(r => !r.signal.aborted));
    requests[held].resolve('new');
    await flush();
    for (const request of requests.slice(0, held)) {
      assert.ok(request.signal.aborted);
      request.resolve('old');
    }
    await flush();
    assert.deepEqual(applied, ['new']);
  });
}

test('two stalled reads cannot consume the last signal in a short burst', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  resource.invalidate();
  await tick(100);
  resource.invalidate();
  await tick(100);
  resource.invalidate();
  await tick(320);
  assert.equal(requests.length, 2);
  await tick(500);
  assert.equal(requests.length, 3);
  requests[2].resolve('new');
  await flush();
  requests[1].resolve('stale');
  requests[0].resolve('stale');
  await tick(45000);
  assert.equal(requests.length, 3);
  assert.deepEqual(applied, ['new']);
});

test('a coalesced burst gets a single standby if the first read stalls', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  for (let i = 0; i < 50; i++) resource.invalidate();
  await tick(4);
  assert.equal(requests.length, 1);
  await tick(500);
  assert.equal(requests.length, 2);
  requests[1].resolve('latest');
  await flush();
  await tick(45000);
  assert.ok(requests[0].signal.aborted);
  assert.equal(requests.length, 2);
  assert.deepEqual(applied, ['latest']);
});

test('a completed burst cancels its spare attempts, including on repeated server errors', async t => {
  const {resource, requests, applied, failures, tick} = fixture(t);
  for (let i = 0; i < 50; i++) resource.invalidate();
  await tick(4);
  requests[0].resolve(undefined);
  await flush();
  await tick(300);
  requests[1].resolve(undefined);
  await flush();
  await tick(90000);
  assert.equal(requests.length, 2);
  assert.equal(failures.length, 2);
  assert.deepEqual(applied, []);
});

for (const first of ['fresh', undefined]) {
  test(`a 550ms ${first ? 'success' : 'failure'} stops extra reads for the same burst`, async t => {
    const {resource, requests, applied, failures, tick} = fixture(t);
    for (let i = 0; i < 50; i++) resource.invalidate();
    await tick(4);
    await tick(400);
    assert.equal(requests.length, 2);
    await tick(150);
    requests[0].resolve(first);
    await flush();
    await tick(400);
    requests[1].resolve(undefined);
    await flush();
    await tick(90000);
    assert.equal(requests.length, 2);
    assert.deepEqual(applied, first ? [first] : []);
    assert.equal(failures.length, first ? 0 : 1);
  });
}

test('an older success can display while a newer failed read waits for its retry', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  const initial = resource.poll();
  for (let i = 0; i < 10; i++) resource.invalidate();
  await tick(500);
  requests[1].reject(Error('network error'));
  await flush();
  requests[0].resolve('partial');
  await initial;
  assert.deepEqual(applied, ['partial']);
  await tick(300);
  requests[2].resolve('latest');
  await flush();
  await tick(90000);
  assert.equal(requests.length, 3);
  assert.deepEqual(applied, ['partial', 'latest']);
});

test('blocked chat and status share capacity without aborting each other', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  const statuses = [];
  const status = createRefresher({
    load(signal) { return new Promise(resolve => statuses.push({signal, resolve})); },
    apply() {},
  });
  t.after(() => status.close());
  const active = () => [...requests, ...statuses].filter(r => !r.signal.aborted);
  for (let i = 0; i < 60; i++) {
    resource.invalidate();
    status.invalidate();
    await tick(100);
    assert.ok(active().length <= 4);
  }
  assert.equal(requests.length, 3);
  assert.equal(statuses.length, 3);
  await tick(1200);
  assert.equal(requests.length, 4);
  assert.equal(statuses.length, 4);
  assert.equal(active().length, 4);
  assert.ok(!requests[0].signal.aborted && !statuses[0].signal.aborted);
  requests[3].resolve('latest');
  await flush();
  assert.deepEqual(applied, ['latest']);
  assert.ok(!statuses[0].signal.aborted && !statuses[3].signal.aborted);
  requests[2].resolve('retired');
  await flush();
  assert.deepEqual(applied, ['latest']);
});

test('50 events spaced 100ms apart stay serialized on 310ms responses', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  let version = 0;
  let arrivals = 0;
  for (let ms = 0; ms < 6000; ms += 2) {
    if (ms < 5000 && ms % 100 === 0) {
      version++;
      resource.invalidate();
    }
    await tick(2);
    if (requests.length > arrivals) {
      const request = requests[arrivals++];
      assert.equal(arrivals, applied.length + 1);
      setTimeout(request.resolve, 310, version);
    }
  }
  assert.ok(requests.length <= 17);
  assert.equal(applied.at(-1), 50);
  assert.ok(requests.every(r => !r.signal.aborted));
});

test('a slow task list can finish across a fallback poll', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  const original = resource.poll();
  await tick(45000);
  const second = resource.poll();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, false);
  await tick(1000);
  requests[0].resolve('first');
  await original;
  assert.deepEqual(applied, ['first']);
  requests[1].resolve('latest');
  await second;
  assert.deepEqual(applied, ['first', 'latest']);
});

test('a successful poll cancels only older reads and a retired result is ignored', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  const original = resource.poll();
  await tick(45000);
  const second = resource.poll();
  await tick(45000);
  const third = resource.poll();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(r => r.signal.aborted), [false, false, false]);
  requests[1].resolve('second');
  await second;
  assert.deepEqual(requests.map(r => r.signal.aborted), [true, false, false]);
  assert.deepEqual(applied, ['second']);
  requests[2].resolve('latest');
  requests[0].resolve('superseded');
  await Promise.all([original, third]);
  assert.deepEqual(applied, ['second', 'latest']);
});

for (const seconds of [18, 46, 91]) {
  test(`continuous events behind a hung request allow a ${seconds}s read to finish`, async t => {
    const {resource, requests, applied, tick} = fixture(t, {preserveSlowReads: true});
    void resource.poll();
    for (let second = 0; second <= seconds; second++) {
      if (second && second % 45 === 0) void resource.poll();
      resource.invalidate();
      await tick(1000);
      // A stalled first read, two event reads and independent polls.
      assert.ok(requests.length <= 3 + Math.floor(second / 45));
    }
    assert.equal(requests.length, 3 + Math.floor(seconds / 45));
    assert.ok(requests.every(r => !r.signal.aborted));
    requests[1].resolve('recovered');
    await flush();
    assert.deepEqual(applied, ['recovered']);
    assert.equal(requests[0].signal.aborted, true);
    assert.ok(requests.slice(2).every(r => !r.signal.aborted));
  });
}

test('the only good read can take 91s behind two stalled polls', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  void resource.poll();
  void resource.poll();
  for (let second = 0; second < 92; second++) {
    resource.invalidate();
    await tick(1000);
  }
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => !r.signal.aborted));
  requests[2].resolve('still useful');
  await flush();
  assert.deepEqual(applied, ['still useful']);
});

for (const [name, preserveSlowReads, index] of [['chat', false, 1], ['tasks', true, 2]]) {
  test(`a 91s ${name} reply can be the only good event read`, async t => {
    const {resource, requests, applied, tick} = fixture(t, {preserveSlowReads});
    for (let second = 0; second < 95; second++) {
      resource.invalidate();
      await tick(1000);
    }
    assert.equal(requests.length, 3);
    assert.ok(requests.every(r => !r.signal.aborted));
    requests[index].resolve('available');
    await flush();
    assert.deepEqual(applied, ['available']);
    assert.ok(requests.slice(0, index).every(r => r.signal.aborted));
    assert.ok(requests.slice(index + 1).every(r => !r.signal.aborted));
  });
}

for (const seconds of [89, 91]) {
  test(`a ${seconds}s task query makes progress across repeated 45s polls`, async t => {
    const {resource, requests, applied, tick} = fixture(t);
    for (let second = 0; second < 270; second++) {
      if (second % 45 === 0) void resource.poll();
      const due = second - seconds;
      if (due >= 0 && due % 45 === 0) requests[due / 45].resolve(due);
      await tick(1000);
    }
    assert.equal(requests.length, 6);
    assert.ok(requests.every(r => !r.signal.aborted));
    assert.deepEqual(applied, seconds === 89 ? [0, 45, 90, 135, 180] : [0, 45, 90, 135]);
  });
}

test('a free slot serves a dirty snapshot immediately even when the newer read hangs', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  const first = resource.poll();
  void resource.poll();
  resource.invalidate();
  requests[0].resolve('first');
  await first;
  await tick(4);
  assert.equal(requests.length, 3);
  requests[2].resolve('most recent');
  await flush();
  assert.deepEqual(applied, ['first', 'most recent']);
  assert.equal(requests[1].signal.aborted, true);
});

test('sustained events cannot build a queue, with one last attempt when traffic quiets', async t => {
  const {resource, requests, tick} = fixture(t);
  for (let i = 0; i < 900; i++) {
    resource.invalidate();
    await tick(100);
  }
  assert.equal(requests.length, 3);
  await tick(1200);
  assert.equal(requests.length, 4);
  assert.ok(!requests[0].signal.aborted);
  assert.ok(requests.filter(r => !r.signal.aborted).length <= 3);
  await tick(45000);
  assert.equal(requests.length, 4);
  resource.close();
  assert.ok(requests.every(r => r.signal.aborted));
  await tick(45000);
  assert.equal(requests.length, 4);
});

test('failed polls cannot launch unbounded event retries while snapshots hang', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  resource.invalidate();
  await tick(4);
  resource.invalidate();
  await tick(500);
  resource.invalidate();
  await tick(500);
  resource.invalidate();
  await tick(1200);
  assert.equal(requests.length, 4);
  for (let i = 0; i < 10; i++) {
    resource.invalidate();
    const probe = resource.poll();
    requests.at(-1).resolve(undefined);
    await probe;
    await tick(300);
    assert.equal(requests.length, 4 + i + 1);
  }
  requests[0].resolve('old');
  await flush();
  await tick(4);
  assert.equal(requests.length, 15);
  requests.at(-1).resolve('new');
  await flush();
  assert.deepEqual(applied, ['old', 'new']);
  assert.ok(requests[1].signal.aborted);
});

test('unmount cancels every pending independent fallback poll', async t => {
  const {resource, requests, tick} = fixture(t);
  for (let i = 0; i < 6; i++) {
    void resource.poll();
    await tick(45000);
  }
  assert.equal(requests.length, 6);
  assert.ok(requests.every(r => !r.signal.aborted));
  resource.close();
  assert.ok(requests.every(r => r.signal.aborted));
});

test('a late failure after a successful replacement cannot set an error or schedule a retry', async t => {
  const {resource, requests, applied, failures, tick} = fixture(t);
  resource.invalidate();
  await tick(4);
  const next = resource.poll();
  requests[1].resolve('good');
  await next;
  requests[0].reject(Error('disconnected'));
  await flush();
  await tick(1000);
  assert.deepEqual(applied, ['good']);
  assert.deepEqual(failures, []);
  assert.equal(requests.length, 2);
});

test('a failed refresh does not discard a pending fallback result', async t => {
  const {resource, requests, applied} = fixture(t);
  const first = resource.poll();
  const second = resource.poll();
  requests[1].resolve(undefined);
  await second;
  requests[0].resolve('still available');
  await first;
  assert.deepEqual(applied, ['still available']);
});

test('cleanup cancels timers, pending requests and trailing updates across remounts', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  resource.invalidate();
  resource.close();
  await tick(4);
  assert.equal(requests.length, 0);
  resource.open();
  const before = resource.run();
  resource.invalidate();
  resource.close();
  assert.ok(requests[0].signal.aborted);
  resource.open();
  const after = resource.run();
  requests[0].resolve('old');
  requests[1].resolve('new');
  await Promise.all([before, after]);
  await tick(500);
  assert.equal(requests.length, 2);
  assert.deepEqual(applied, ['new']);
});

async function blockedChannels(t, remote = true) {
  const chat = fixture(t);
  function sibling(preserveSlowReads) {
    const requests = [];
    const resource = createRefresher({
      preserveSlowReads,
      load(signal) { return new Promise(resolve => requests.push({signal, resolve})); },
      apply() {},
    });
    t.after(() => resource.close());
    return {resource, requests};
  }
  const status = sibling(false), tasks = sibling(remote);
  const channels = [chat, status, tasks];
  for (let i = 0; i < 50; i++) for (const {resource} of channels) resource.invalidate();
  await chat.tick(4);
  await chat.tick(400);
  const counts = () => channels.map(c => c.requests.length);
  assert.deepEqual(counts(), [2, 1, 1]);
  return {chat, status, tasks, counts, tick: chat.tick};
}

test('a released standby wakes chat status without duplicating a remote task query', async t => {
  const {chat, tasks, counts, tick} = await blockedChannels(t);
  await tick(1200);
  assert.ok(chat.requests[1].signal.aborted);
  assert.deepEqual(counts(), [3, 1, 1]);
  chat.requests[2].resolve('new');
  await flush();
  await tick(4);
  assert.deepEqual(counts(), [3, 2, 1]);
  tasks.resource.invalidate();
  await tick(400);
  assert.deepEqual(counts(), [3, 2, 2]);
  assert.ok(tasks.requests.every(r => !r.signal.aborted));
});

test('a fresh event bypasses a deferred standby and closing cancels a deferred wake', async t => {
  const {chat, status, tasks, counts, tick} = await blockedChannels(t, false);
  status.resource.invalidate();
  await tick(400);
  assert.deepEqual(counts(), [2, 2, 1]);
  tasks.resource.close();
  tasks.resource.open();
  status.requests[1].resolve('new');
  chat.requests[1].resolve('new');
  await flush();
  await tick(45000);
  assert.deepEqual(counts(), [2, 2, 1]);
  assert.ok(tasks.requests[0].signal.aborted);
});

for (const burst of [false, true]) {
  test(`a 1s second reply survives concurrent stalls after ${burst ? '50 coalesced' : '3 spaced'} events`, async t => {
    const {resource, requests, applied, tick} = fixture(t);
    const status = createRefresher({load: () => new Promise(() => {}), apply() {}});
    t.after(() => status.close());
    function signal() { resource.invalidate(); status.invalidate(); }
    signal();
    if (burst) for (let i = 1; i < 50; ++i) signal();
    await tick(4);
    if (burst) {
      await tick(400);
    } else {
      await tick(96);
      signal();
      await tick(100);
      signal();
      await tick(300);
    }
    assert.equal(requests.length, 2);
    await tick(400);
    assert.equal(requests[1].signal.aborted, false);
    await tick(600);
    requests[1].resolve('fresh');
    await flush();
    await tick(20000);
    assert.deepEqual(applied, ['fresh']);
    assert.equal(requests.length, 2);
  });
}

async function snapshotApi(t) {
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {configurable: true, value: new URL('http://127.0.0.1/')});
  t.after(() => {
    if (location) Object.defineProperty(globalThis, 'location', location);
    else delete globalThis.location;
  });
  return (await import('../app-ui/src/types.ts')).api;
}

test('only snapshot GETs bypass the browser cache while a prior response waits for headers', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls.push(options);
    return new Response('{}');
  });
  const api = await snapshotApi(t);
  const {signal} = new AbortController();
  await api('/api/status', undefined, {signal});
  await api('/api/status');
  await api('/api/task/list', {}, {signal});
  assert.deepEqual(calls.map(c => [c.method, c.cache]), [
    ['GET', 'no-store'], ['GET', undefined], ['POST', undefined],
  ]);
  assert.equal(calls[0].signal, signal);
});


for (const [http, delay] of [[200, 3100], [429, 20], [429, 3100]]) {
  test(`one remote task POST for 50 coalesced events with HTTP ${http} and a ${delay}ms body`, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const api = await snapshotApi(t);
    const applied = [];
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      assert.equal(options.method, 'POST');
      ++calls;
      return {
        status: http,
        json: () => new Promise(resolve => setTimeout(resolve, delay, {tasks: ['result']})),
      };
    });
    const tasks = createRefresher({
      preserveSlowReads: true,
      load: (signal, onRateLimit) =>
        api('/api/task/list', {}, {signal, onRateLimit}).then(v => v.tasks),
      apply(value) { applied.push(value); },
    });
    t.after(() => tasks.close());
    for (let i = 0; i < 50; ++i) tasks.invalidate();
    t.mock.timers.tick(4);
    await flush();
    for (let ms = 0; ms < 4800; ms += 100) {
      if (ms === 100 && http === 429 && delay > 100) tasks.invalidate();
      t.mock.timers.tick(100);
      await flush();
    }
    assert.equal(calls, 1);
    assert.deepEqual(applied, http === 200 ? [['result']] : []);
    tasks.invalidate();
    t.mock.timers.tick(4);
    await flush();
    assert.equal(calls, 2);
  });
}

test('a stalled 429 body cannot block manual and fallback reads or a later recovery', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const requests = [], applied = [];
  const tasks = createRefresher({
    preserveSlowReads: true,
    load(signal, onRateLimit) {
      return new Promise(resolve => requests.push({signal, onRateLimit, resolve}));
    },
    apply(value) { applied.push(value); },
  });
  t.after(() => tasks.close());
  tasks.invalidate();
  t.mock.timers.tick(4);
  requests[0].onRateLimit();
  tasks.invalidate();
  t.mock.timers.tick(45000);
  assert.equal(requests.length, 1);
  void tasks.poll();
  requests[1].onRateLimit();
  const manual = tasks.run();
  requests[2].resolve('available');
  await manual;
  assert.ok(requests[0].signal.aborted && requests[1].signal.aborted);
  tasks.invalidate();
  t.mock.timers.tick(4);
  requests[3].resolve('latest');
  await flush();
  assert.deepEqual(applied, ['available', 'latest']);
});
