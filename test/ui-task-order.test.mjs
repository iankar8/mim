import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createTaskRefresher } from '../app-ui/src/taskRefresh.ts';

function fixture(t) {
  const requests = [], applied = [];
  const tasks = createTaskRefresher({
    load: (signal, onRateLimit) => new Promise((resolve, reject) => {
      requests.push({ signal, onRateLimit, resolve, reject });
    }),
    apply: rows => applied.push(rows),
  });
  t.after(() => tasks.close());
  function read() {
    const done = tasks.run();
    return { ...requests.at(-1), done };
  }
  return { tasks, requests, applied, read };
}

test('only defer is protected on lists started before or during Run now', async t => {
  const { tasks, read, applied } = fixture(t);
  const old = read();
  const finish = tasks.beginRun('A');
  const during = read();
  const other = { id: 'B', defer: 'idle', title: 'Also updated' };
  old.resolve([{ id: 'A', defer: 'idle', title: 'Renamed' }, other]);
  await old.done;
  assert.deepEqual(applied[0], [{ id: 'A', defer: undefined, title: 'Renamed' }, other]);
  assert.equal(tasks.beginRun('A'), undefined);
  finish(true);
  const later = read();
  later.reject(new Error('list unavailable'));
  await later.done;
  during.resolve([{ id: 'A', defer: 'idle', state: 'claimed' }, other]);
  await during.done;
  assert.deepEqual(applied[1], [{ id: 'A', defer: undefined, state: 'claimed' }, other]);
  assert.equal(tasks.beginRun('A'), undefined);
});

test('a failed send stays retryable after an older defer-free list and failed reload', async t => {
  const { tasks, read, applied } = fixture(t);
  const old = read();
  tasks.beginRun('A')(false);
  const reload = read();
  reload.resolve(undefined);
  await reload.done;
  const unconfirmed = { id: 'A', delivery: 'unconfirmed', sends_as: 'Original' };
  old.resolve([unconfirmed]);
  await old.done;
  assert.deepEqual(applied.at(-1), [{ ...unconfirmed, defer: 'idle' }]);
  const retry = tasks.beginRun('A');
  assert.equal(typeof retry, 'function');
  retry(true);
  assert.equal(tasks.beginRun('A'), undefined);
});

test('an authoritative requeue can reuse the very same object and list', async t => {
  const { tasks, read, applied } = fixture(t);
  const queued = Object.freeze({ id: 'A', defer: 'idle' });
  const page = Object.freeze([queued]);
  const old = read();
  tasks.beginRun('A')(true);
  const newer = read();
  old.resolve(page);
  await old.done;
  assert.equal(applied.at(-1)[0].defer, undefined);
  newer.resolve(page);
  await newer.done;
  assert.equal(applied.at(-1)[0], queued);
  assert.equal(typeof tasks.beginRun('A'), 'function');
});

test('a newer success retires the older reply and honors independent runs', async t => {
  const { tasks, read, applied } = fixture(t);
  const old = read();
  tasks.beginRun('A')(true);
  const latest = read();
  tasks.beginRun('B')(true);
  latest.resolve([{ id: 'A', defer: 'idle' }, { id: 'B', defer: 'idle' }]);
  await latest.done;
  assert.ok(old.signal.aborted);
  old.resolve([{ id: 'B', defer: 'idle' }]);
  await old.done;
  assert.deepEqual(applied, [[{ id: 'A', defer: 'idle' }, { id: 'B', defer: undefined }]]);
});

test('a stalled 429 suppresses automatic reads without consuming the next successful poll', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tasks, requests, read, applied } = fixture(t);
  const old = read();
  tasks.beginRun('A')(true);
  const limited = read();
  limited.onRateLimit();
  for (let i = 0; i < 20; i++) tasks.invalidate();
  t.mock.timers.tick(45000);
  await flush();
  assert.equal(requests.length, 2);
  old.resolve([{ id: 'A', defer: 'idle' }]);
  await old.done;
  assert.equal(applied.at(-1)[0].defer, undefined);
  const next = tasks.poll();
  requests[2].resolve([{ id: 'A', defer: 'idle' }]);
  await next;
  assert.ok(limited.signal.aborted);
  limited.resolve([]);
  await limited.done;
  assert.equal(applied.at(-1)[0].defer, 'idle');
});

test('closing the owner clears runs and ignores late completions from the old owner', async t => {
  const { tasks, read, applied } = fixture(t);
  const old = read();
  const finish = tasks.beginRun('A');
  tasks.close();
  tasks.open();
  const next = tasks.beginRun('A');
  finish(false);
  old.resolve([{ id: 'A', defer: 'idle' }]);
  await old.done;
  assert.equal(typeof next, 'function');
  assert.equal(tasks.beginRun('A'), undefined);
  assert.deepEqual(applied, []);
});
