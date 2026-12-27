import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../client/aim.mjs';
import { Home } from '../client/home.mjs';

await A.ready;
function fixture(t) {
  const device = A.newDevice(), to = {handle: 'bob', agent: 'codex'};
  const messages = [], lookups = [], docs = {}, senders = {};
  const box = {messages, cert_warning: {status: 'expiring_soon'}, delivery_alerts: [{id: 'alert'}]};
  const f = {messages, lookups, docs, box, now: 0, saves: 0, lookup: handle => docs[handle]};
  t.mock.method(performance, 'now', () => f.now);
  for (const handle of ['alice', 'carol']) {
    const identity = A.newIdentity();
    docs[handle] = {identity_key: identity.pub, homes: []};
    for (const home_id of ['mac', 'vm']) {
      const sender = senders[handle + home_id] = A.newDevice();
      const cert = A.certify(identity, {handle, home_id, sign_key: sender.sign_pub, box_key: sender.box_pub, agents: ['claude']});
      docs[handle].homes.push({home_id, cert});
    }
  }
  f.add = (handle = 'alice', home = 'mac', sender = senders[handle + home]) => {
    const id = 'm_' + messages.length;
    const envelope = A.seal(sender, {handle, home, agent: 'claude'}, to, device.box_pub, {text: id});
    const m = {id, from_handle: handle, from_home: home, to_agent: to.agent, envelope};
    messages.push(m);
    return m;
  };
  f.home = new Home({relay: 'https://test.invalid', state: {handle: to.handle, device}, save: () => f.saves++,
    fetchImpl: async url => {
      if (url.endsWith('/v2/inbox')) return Response.json(box);
      const handle = url.split('/').at(-1);
      lookups.push(handle);
      return Response.json(f.lookup(handle));
    }});
  return f;
}

test('interleaved homes share one lookup per sender per poll, preserving order and metadata', async t => {
  const f = fixture(t);
  const check = t.mock.method(f.home.pins, 'check');
  for (let i = 0; i < 100; i++) f.add(i % 3 ? 'alice' : 'carol', i % 2 ? 'mac' : 'vm');
  const result = await f.home.inbox();
  assert.deepEqual(result.messages.map(m => m.body.text), f.messages.map(m => m.id));
  assert.deepEqual(result.rejected, []);
  assert.deepEqual(result.cert_warning, f.box.cert_warning);
  assert.deepEqual(result.delivery_alerts, f.box.delivery_alerts);
  assert.deepEqual(f.lookups, ['carol', 'alice']);
  assert.equal(check.mock.callCount(), 100);
  assert.equal(f.saves, 1);
  f.docs.alice.homes = []; // revoked before the next poll
  f.messages.splice(2);
  const next = await f.home.inbox();
  assert.deepEqual(next.messages.map(m => m.id), ['m_0']);
  assert.deepEqual(next.rejected.map(m => m.id), ['m_1']);
  assert.deepEqual(f.lookups, ['carol', 'alice', 'carol', 'alice']);
});

test('a missing home is fetched again and a certificate expiring on a cache hit is refused', async t => {
  let wall = Date.now();
  t.mock.method(Date, 'now', () => wall);
  const f = fixture(t);
  f.add(); f.add('alice', 'vm'); f.add('carol'); f.add();
  f.lookup = h => {
    if (f.lookups.length === 1) return {...f.docs[h], homes: f.docs[h].homes.slice(0, 1)};
    if (h === 'carol') wall = f.docs.alice.homes[0].cert.payload.expires_at * 1000;
    return f.docs[h];
  };
  const result = await f.home.inbox();
  assert.deepEqual(f.lookups, ['alice', 'alice', 'carol', 'alice']);
  assert.deepEqual(result.messages.map(m => m.id), ['m_0', 'm_1']);
  assert.deepEqual(result.rejected.map(m => m.id), ['m_2', 'm_3']);
  assert.ok(result.rejected.every(m => m.error === 'sender home not verified'));
});

test('cached sender still requires the correct signature, routing and home certificate', async t => {
  const f = fixture(t);
  f.add();
  f.add('alice', 'mac', A.newDevice());
  f.add().to_agent = 'other';
  f.docs.alice.homes[1].cert.sig = '';
  f.add('alice', 'vm');
  f.add();
  const result = await f.home.inbox();
  assert.deepEqual(result.messages.map(m => m.id), ['m_0', 'm_4']);
  assert.deepEqual(result.rejected.map(m => m.error), ['Bad sender signature', 'routing mismatch', 'sender home not verified']);
  assert.equal(f.lookups.length, 3); // retry missing/invalid home, then discard that failed refresh
});

test('dropped or malformed identity responses do not poison later lookups', async t => {
  const f = fixture(t);
  for (let i = 0; i < 4; i++) f.add();
  f.lookup = h => {
    if (f.lookups.length === 1) throw Error('connection reset');
    if (f.lookups.length === 2) return {};
    return f.docs[h];
  };
  const result = await f.home.inbox();
  assert.deepEqual(result.messages.map(m => m.id), ['m_2', 'm_3']);
  assert.deepEqual(result.rejected.map(m => m.id), ['m_0', 'm_1']);
  assert.equal(f.lookups.length, 3);
});

test('a long poll refreshes sender information and refuses an identity change', async t => {
  const f = fixture(t);
  f.add(); f.add('carol'); f.add();
  f.lookup = h => {
    if (h === 'carol') f.now = 1000;
    if (h === 'alice' && f.now) return {...f.docs[h], identity_key: A.newIdentity().pub};
    return f.docs[h];
  };
  const result = await f.home.inbox();
  assert.deepEqual(f.lookups, ['alice', 'carol', 'alice']);
  assert.deepEqual(result.rejected.map(m => m.error), ['sender identity changed']);
  assert.equal(f.home.st.pins.alice, f.docs.alice.identity_key);
});
