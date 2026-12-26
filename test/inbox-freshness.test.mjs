import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';

await A.ready;
function page(t, handles) {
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
    const envelope = A.seal(devices.get(handle), from, to, device.box_pub, {text: 'body ' + i});
    return {id: 'm' + i, from_handle: handle, from_home: from.home, to_agent: to.agent, envelope};
  });
  const f = {clock: 0, messages, docs, lookups: []};
  t.mock.method(performance, 'now', () => f.clock);
  f.home = new Home({relay: 'https://invalid.test', state: {handle: to.handle, device}, fetchImpl: async url => {
    if (url.endsWith('/v2/inbox')) return Response.json({messages: f.messages});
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
