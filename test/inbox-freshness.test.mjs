import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';

await A.ready;
function page(t, handles, bodyAt = i => ({text: 'body ' + i})) {
  const device = A.newDevice(), to = {handle: 'owner', agent: 'codex'};
  const docs = new Map(), devices = new Map();
  for (const handle of new Set(handles)) {
    const identity = A.newIdentity(), sender = A.newDevice(), home_id = 'h_' + handle;
    const cert = A.certify(identity, {handle, home_id, sign_key: sender.sign_pub, box_key: sender.box_pub, agents: ['claude']});
    devices.set(handle, sender);
    docs.set(handle, {identity_key: identity.pub, homes: [{home_id, cert}]});
  }
  const messages = handles.map((handle, i) => {
    const from = {handle, home: 'h_' + handle, agent: 'claude'};
    const body = bodyAt(i), target = body.receipt ? {...to, agent: 'me'} : to;
    const envelope = A.seal(devices.get(handle), from, target, device.box_pub, body);
    return {id: 'm' + i, from_handle: handle, from_home: from.home, to_agent: target.agent, envelope};
  });
  const f = {clock: 0, messages, docs, lookups: []};
  t.mock.method(performance, 'now', () => f.clock);
  f.home = new Home({relay: 'https://invalid.test', state: {handle: to.handle, device}, fetchImpl: async url => {
    if (url.endsWith('/v2/inbox')) return Response.json({messages: f.messages, ...f.metadata});
    const handle = url.split('/').at(-1);
    f.lookups.push(handle);
    await f.onLookup?.(handle);
    return Response.json(docs.get(handle));
  }});
  return f;
}

test('a cache hit near the directory deadline does not extend its lifetime', async t => {
  const f = page(t, ['alice', 'bob', 'alice', 'carol', 'alice']);
  f.onLookup = handle => {
    if (handle === 'bob') f.clock = 199;
    if (handle === 'carol') {
      f.docs.get('alice').homes = [];
      f.clock = 200;
    }
  };
  const box = await f.home.inbox();
  assert.deepEqual(f.lookups, ['alice', 'bob', 'carol', 'alice']);
  assert.deepEqual(box.messages.map(m => m.id), ['m0', 'm1', 'm2', 'm3']);
  assert.deepEqual(box.rejected.map(m => [m.id, m.error]), [['m4', 'sender home not verified']]);
});

test('overlapping polls fetch independently and a slow lookup cannot hide a revocation', async t => {
  const f = page(t, ['alice', 'bob', 'alice']);
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  f.onLookup = async handle => {
    if (handle === 'bob') {
      waiting.resolve();
      await resume.promise;
    }
  };
  const first = f.home.inbox();
  await waiting.promise;
  f.docs.get('alice').homes = [];
  f.messages = [f.messages[2]];
  const second = await f.home.inbox();
  assert.deepEqual(second.messages, []);
  assert.deepEqual(second.rejected.map(m => m.id), ['m2']);
  f.clock = 500;
  resume.resolve();
  const box = await first;
  assert.deepEqual(box.messages.map(m => m.id), ['m0', 'm1']);
  assert.deepEqual(box.rejected.map(m => m.id), ['m2']);
  assert.deepEqual(f.lookups, ['alice', 'bob', 'alice', 'alice']);
});

test('revocation is checked again when verification itself crosses the deadline', async t => {
  const f = page(t, ['alice', 'alice']);
  const check = f.home.pins.check.bind(f.home.pins);
  let checks = 0;
  t.mock.method(f.home.pins, 'check', (...args) => {
    const result = check(...args);
    if (++checks === 2) {
      f.docs.get('alice').homes = [];
      f.clock = 201;
    }
    return result;
  });
  const box = await f.home.inbox();
  assert.deepEqual(f.lookups, ['alice', 'alice']);
  assert.deepEqual(box.messages.map(m => m.id), ['m0']);
  assert.deepEqual(box.rejected.map(m => m.id), ['m1']);
});

test('five slow requests held for approval cannot hide the receipt behind them', async t => {
  const f = page(t, ['alice', 'bob', 'carol', 'dora', 'ellen', 'frank'],
    i => i === 5 ? {receipt: 'delivered', for: 'outgoing'} : {text: 'awaiting approval'});
  f.onLookup = handle => { f.clock += handle === 'frank' ? 100 : 5050; };
  // The daemon cannot assume a processed prefix will be ACKed. Holding the
  // first five rows leaves them in the same positions on every poll.
  const box = await f.home.inbox({deadline: 25000});
  assert.equal(f.clock, 25350);
  assert.deepEqual(box.messages.map(m => m.id), f.messages.map(m => m.id));
  const receipts = box.messages.filter(m => m.body.receipt).map(m => m.id);
  assert.deepEqual(receipts, ['m5']);
  f.messages = f.messages.filter(m => !receipts.includes(m.id));
  const next = await f.home.inbox();
  assert.deepEqual(next.messages.map(m => m.id), ['m0', 'm1', 'm2', 'm3', 'm4']);
});

test('slow interleaved lookups preserve both accepted and rejected order', async t => {
  const handles = ['alice', 'bob', 'carol', 'dora', 'ellen'];
  const f = page(t, Array.from({length: 20}, (_, i) => handles[i % handles.length]));
  f.metadata = {cert_warning: {status: 'expiring_soon'}, delivery_alerts: [{id: 'alert'}]};
  const bad = [8, 10, 17];
  for (const i of bad) f.messages[i].to_agent = 'wrong';
  f.onLookup = () => { f.clock += 310; };
  const box = await f.home.inbox();
  assert.deepEqual(box.messages.map(m => m.id), f.messages.filter((_, i) => !bad.includes(i)).map(m => m.id));
  assert.deepEqual(box.rejected.map(m => [m.id, m.error]), bad.map(i => ['m' + i, 'routing mismatch']));
  assert.deepEqual(box.cert_warning, f.metadata.cert_warning);
  assert.deepEqual(box.delivery_alerts, f.metadata.delivery_alerts);
  assert.deepEqual(f.lookups, [...handles, ...handles]);
});

test('at the deadline a regrouped inbox exposes only the contiguous resolved prefix', async t => {
  const f = page(t, ['alice', 'bob', 'alice', 'bob', 'alice', 'bob', 'alice', 'bob']);
  f.metadata = {cert_warning: {status: 'expired'}, delivery_alerts: [{id: 'alert'}]};
  f.messages[2].to_agent = f.messages[4].to_agent = 'wrong';
  const controller = new AbortController(), waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  f.onLookup = async handle => {
    f.clock += 310;
    if (handle === 'bob' && f.lookups.length === 4) {
      waiting.resolve();
      await resume.promise; // Ignore cancellation until after the snapshot.
    }
  };
  let snapshot;
  const pending = f.home.inbox({signal: controller.signal, onPage: read => { snapshot = read; }});
  await waiting.promise;
  assert.deepEqual(f.lookups, ['alice', 'bob', 'alice', 'bob']);
  controller.abort(new Error('deadline'));
  const box = snapshot();
  // Rows 4 and 6 were already checked in Alice's group, after the hole at 3.
  assert.deepEqual(box.messages.map(m => m.id), ['m0', 'm1']);
  assert.deepEqual(box.rejected.map(m => m.id), ['m2']);
  assert.deepEqual(box.deferred, ['m3', 'm4', 'm5', 'm6', 'm7']);
  assert.deepEqual(box.cert_warning, f.metadata.cert_warning);
  assert.deepEqual(box.delivery_alerts, f.metadata.delivery_alerts);
  const original = structuredClone(box);
  resume.resolve();
  await assert.rejects(pending, /deadline/);
  assert.deepEqual(box, original);
  f.messages = f.messages.slice(3);
  const next = await f.home.inbox();
  assert.deepEqual(next.messages.map(m => m.id), ['m3', 'm5', 'm6', 'm7']);
  assert.deepEqual(next.rejected.map(m => m.id), ['m4']);
});
