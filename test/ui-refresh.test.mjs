import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createRefresher } from '../app-ui/src/refresh.ts';

function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  const requests = [], applied = [];
  const resource = createRefresher({
    load(signal) {
      return new Promise((resolve, reject) => requests.push({signal, resolve, reject}));
    },
    apply(value) { applied.push(value); },
  });
  t.after(() => resource.close());
  return {
    resource, requests, applied,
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
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve('new');
  await next;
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

test('a stalled read cannot suppress later events and cannot overwrite recovery', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  resource.invalidate();
  await tick(4);
  for (let i = 0; i < 15; i++) {
    resource.invalidate();
    await tick(1000);
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, false);
  requests[1].resolve('new');
  await flush();
  assert.ok(requests[0].signal.aborted);
  requests[0].resolve('old');
  await flush();
  assert.deepEqual(applied, ['new']);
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

test('only the two newest pending polls survive and a late retired response is ignored', async t => {
  const {resource, requests, applied, tick} = fixture(t);
  const original = resource.poll();
  await tick(45000);
  const second = resource.poll();
  await tick(45000);
  const third = resource.poll();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(r => r.signal.aborted), [true, false, false]);
  requests[1].resolve('second');
  await second;
  assert.deepEqual(applied, ['second']);
  requests[2].resolve('latest');
  requests[0].resolve('superseded');
  await Promise.all([original, third]);
  assert.deepEqual(applied, ['second', 'latest']);
});

for (const seconds of [18, 46]) {
  test(`continuous events behind a hung request allow a ${seconds}s read to finish`, async t => {
    const {resource, requests, applied, tick} = fixture(t);
    void resource.poll();
    for (let second = 0; second < 15 + seconds; second++) {
      if (second === 45) void resource.poll();
      resource.invalidate();
      await tick(1000);
      assert.ok(requests.filter(r => !r.signal.aborted).length <= 2);
    }
    assert.equal(requests.length, seconds === 18 ? 2 : 3);
    assert.equal(requests[1].signal.aborted, false);
    requests[1].resolve('recovered');
    await flush();
    assert.deepEqual(applied, ['recovered']);
    assert.equal(requests[0].signal.aborted, true);
  });
}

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
