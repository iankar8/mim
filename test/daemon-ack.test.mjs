import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { withHome } from '../bench/ack.mjs';

const records = (s, name = 'threads.jsonl') => s.read(name).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const reactionCount = s => records(s).filter(row => row.patch?.reactions).length;

test('a full page of completed receipts is durable before a single ACK and the next page can advance', () =>
  withHome(async s => {
    s.receipts(109);
    s.start();
    await s.until(() => s.acked.size === 100);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.calls[0].ids, s.calls[0].persisted);
    s.poll();
    await s.until(() => s.acked.size === 109);
    assert.deepEqual(s.calls.map(c => c.ids.length), [100, 9]);
    assert.equal(records(s).filter(row => row.patch?.status === 'delivered').length, 109);
  }, { rows:109, ackDelay:15 }));

for (const tls of [false, true]) test(`${tls ? 'HTTPS' : 'HTTP'} redelivery retries a dropped ACK without toggling a reaction again`, () =>
  withHome(async s => {
    s.drop = true;
    s.receipts(2);
    s.enqueue('reaction', {reaction:{emoji:'👀', for:'m0'}});
    s.start();
    await s.until(() => s.calls.length > 0);
    assert.deepEqual(s.calls[0].ids, ['r0', 'r1', 'reaction']);
    s.drop = false;
    s.poll();
    await s.until(() => s.acked.size === 3);
    assert.deepEqual(s.calls.map(c => c.ids), [s.calls[0].ids, s.calls[0].ids]);
    assert.equal(reactionCount(s), 1);
  }, {tls}));

test('busy and deferred work stay pending, finished messages survive lost ACKs and a cold restart', () =>
  withHome(async s => {
    s.write('retries.json', JSON.stringify({later:{count:1, nextAt:Date.now() + 60000, at:Date.now()}}));
    s.drop = true;
    s.enqueue('work', {text:'Hello'}, 'local');
    s.enqueue('later', {text:'Pending retry'}, 'local');
    s.enqueue('reaction', {reaction:{emoji:'👀', for:'m0'}});
    s.start();
    await s.until(() => s.read('queue/local/inbox/work.json') && s.calls.length > 0);
    s.poll();
    await s.until(() => s.calls.length >= 2);
    assert.deepEqual(s.calls.map(c => c.ids), [['reaction'], ['reaction']]);
    s.write('queue/local/outbox/work.reply.txt', 'Finished');
    await s.until(() => s.calls.some(c => c.ids.includes('work')));
    assert.equal(s.sends.length, 1);
    await s.stop();
    s.drop = false;
    s.start();
    await s.until(() => s.acked.size === 2);
    assert.deepEqual(s.calls.at(-1).ids, ['work', 'reaction']);
    assert.deepEqual([...s.acked], ['work', 'reaction']);
    assert.equal(reactionCount(s), 1);
    assert.equal(s.read('queue/local/inbox/work.json'), '');
    assert.equal(s.read('queue/local/inbox/later.json'), '');
    assert.equal(JSON.parse(s.read('wakes.json')).length, 1);
    assert.equal(s.sends.length, 1);
  }, { agent:true }));

test('failed persistence cannot ACK a reaction or apply it twice while the daemon retries', () =>
  withHome(async s => {
    const file = join(s.dir, 'handled.json');
    mkdirSync(file); // force the atomic rename to fail
    s.enqueue('reaction', {reaction:{emoji:'👀', for:'m0'}});
    s.start();
    await s.until(() => s.read('events.jsonl').includes('reaction_received'));
    assert.equal(s.calls.length, 0);
    rmSync(file, {recursive:true});
    s.poll();
    await s.until(() => s.acked.has('reaction'));
    assert.deepEqual(s.calls[0].persisted, ['reaction']);
    assert.equal(reactionCount(s), 1);
  }));

test('a rejected sender home is still acknowledged separately and never applied', () =>
  withHome(async s => {
    s.enqueue('bad', {receipt:'delivered', for:'m2'}).from_home = 'uncertified';
    s.receipts(2);
    s.start();
    await s.until(() => s.acked.size === 3);
    assert.deepEqual(s.calls.map(c => c.ids), [['bad'], ['r0', 'r1']]);
    assert.deepEqual(s.calls.at(-1).persisted, ['r0', 'r1']);
    assert.equal(records(s).some(row => row.id === 'm2' && row.patch), false);
    await s.until(() => records(s, 'events.jsonl').some(r => r.id === 'bad' && r.outcome === 'rejected'));
  }));

test('HTTPS reconnect verifies a lost ACK again without repeating a pending invite', () =>
  withHome(async s => {
    const account = JSON.parse(s.read('secrets/bench.json'));
    s.write('secrets/bench.json', JSON.stringify({...account, account_token:'fixture'}));
    const deferred = () => records(s, 'events.jsonl').filter(e =>
      e.outcome === 'reconnect_verification_deferred' || e.outcome === 'sender_lookup_deferred').length;
    let release;
    s.inviteGate = new Promise(resolve => { release = resolve; });
    try {
      // One HTTPS socket stays occupied by the non-idempotent action.
      s.enqueue('invite', {text:'MIM invite'}, 'local');
      s.receipts(1);
      s.drop = true;
      s.start();
      await s.until(() => s.inviteRequests === 1 && s.calls.length === 1);
      assert.deepEqual(s.calls[0].ids, ['r0']);

      // Neither the catch-up read nor the next live wake can confirm even
      // the previously handled receipt while verification is unavailable.
      s.drop = false;
      s.directoryDown = true;
      s.disconnect();
      await s.until(() => deferred() === 1);
      s.poll();
      await s.until(() => deferred() === 2);
      assert.equal(s.calls.length, 1);
      assert.equal(s.sends.length, 0);

      s.directoryDown = false;
      s.enqueue('bad', {receipt:'delivered', for:'m1'}).from_home = 'uncertified';
      s.poll();
      await s.until(() => s.acked.has('r0'));
      assert.deepEqual([...s.acked], ['r0']);
      assert.equal(s.inviteRequests, 1);
    } finally { release(); }
    await s.until(() => s.acked.has('invite'));
    assert.deepEqual(s.calls.map(c => c.ids), [['r0'], ['r0'], ['invite']]);
    assert.equal(s.inviteRequests, 1);
    assert.equal(s.sends.length, 1);
    assert.equal(s.replyBody(s.sends[0]).in_reply_to, 'invite');
    assert.equal(records(s).filter(row => row.id === 'm0' && row.patch?.status === 'delivered').length, 1);
  }, {tls:true, agent:true}));

test('a full page recovers from repeated dropped ACKs without blocking the next page', () =>
  withHome(async s => {
    const page = Array.from({length:100}, (_, i) => 'r' + i);
    const retry = Promise.withResolvers(), last = Promise.withResolvers();
    s.receipts(101);
    s.drop = true;
    s.ackGate = retry.promise;
    s.start();
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await s.until(() => s.calls[attempt - 1]?.aborted);
        assert.equal(s.calls.length, attempt);
        assert.equal(s.acked.size, 0);
        if (attempt === 3) s.drop = false;
        s.poll();
      }
      await s.until(() => s.calls.length === 4);
      assert.equal(s.acked.size, 0);
      assert.equal(s.polls, 4);
      // The confirmed retry can advance the page faster than the fixture's
      // sampling interval. Hold only the final ACK while inspecting that boundary.
      s.ackGate = last.promise;
      retry.resolve();
      await s.until(() => s.calls.length === 5);
      assert.equal(s.polls, 5);
      assert.deepEqual([...s.acked], page);
      assert.ok(s.calls[3].end <= s.calls[4].at);
      const lookups = s.identities;
      s.poll(); // An explicit wake while the final ACK is pending must be harmless.
      await s.until(() => s.identities > lookups);
      assert.equal(s.polls, 6);
      assert.deepEqual([...s.acked], page);
    } finally { retry.resolve(); last.resolve(); }
    await s.until(() => s.acked.size === 101);
    assert.deepEqual([...s.acked], [...page, 'r100']);
    assert.deepEqual(s.calls.map(c => c.ids), [page, page, page, page, ['r100']]);
    assert.ok(s.calls.every(c => c.ids.every(id => c.persisted.includes(id))));
    const delivered = records(s).filter(row => row.patch?.status === 'delivered');
    assert.equal(delivered.length, 101);
    assert.equal(new Set(delivered.map(row => row.id)).size, 101);
  }, { rows:101 }));

test('an overlapping poll only ACKs new completions while earlier ACKs are slow', () =>
  withHome(async s => {
    s.receipts(2);
    let release;
    s.ackGate = new Promise(resolve => { release = resolve; });
    s.start();
    await s.until(() => s.calls.length === 1);
    s.enqueue('new', {receipt:'delivered', for:'m2'});
    s.poll();
    await s.until(() => s.calls.length === 2);
    assert.equal(s.calls[0].end, undefined);
    assert.deepEqual(s.calls.map(c => c.ids), [['r0', 'r1'], ['new']]);
    release();
    await s.until(() => s.acked.size === 3);
  }));

for (const [tls, limit] of [[false, 4], [true, 2]]) {
  test(`stalled ACKs release all ${limit} ${tls ? 'HTTPS' : 'HTTP'} sockets so a queued inbox poll can recover`, () =>
    withHome(async s => {
      let release;
      s.ackGate = new Promise(resolve => { release = resolve; });
      try {
        s.receipts(1);
        s.start();
        await s.until(() => s.calls.length === 1);
        for (let i = 1; i < limit; i++) {
          s.enqueue('r' + i, {receipt:'delivered', for:'m' + i});
          s.poll();
          await s.until(() => s.calls.length === i + 1);
        }
        const held = s.calls.slice(), lookups = s.identities;
        assert.deepEqual(held.map(c => c.ids), Array.from({length:limit}, (_, i) => ['r' + i]));
        // Leave all current responses blocked. Subsequent requests may succeed.
        s.ackGate = null;
        s.enqueue('r' + limit, {receipt:'delivered', for:'m' + limit});
        s.poll();
        await s.until(() => s.acked.has('r' + limit) && held.every(c => c.aborted), 29000);
        assert.equal(s.polls, limit + 1);
        assert.ok(s.identities > lookups);
        assert.ok(held.every(c => !c.end));
        // A previous ACK may still be in flight when the queued poll arrives.
        if (s.acked.size < limit + 1) s.poll();
        await s.until(() => s.acked.size === limit + 1);
        release();
        await s.until(() => held.every(c => c.end));
        assert.equal(records(s).filter(row => row.patch?.status === 'delivered').length, limit + 1);
      } finally { release(); }
    }, {tls}));
}

for (const replayFirst of [true, false]) {
  test(`a full handled history keeps redeliveries through lost ACK and restart (replay first: ${replayFirst})`, () =>
    withHome(async s => {
      const replay = ['old-reaction', 'old-job'];
      const older = Array.from({length:1998}, (_, i) => 'past-' + i);
      s.write('handled.json', JSON.stringify([...replay, ...older]));
      if (!replayFirst) s.receipts(3);
      s.enqueue(replay[0], {reaction:{emoji:'👀', for:'m10'}});
      s.enqueue(replay[1], {text:'Already answered'}, 'local');
      if (replayFirst) s.receipts(3);
      const fresh = ['r0', 'r1', 'r2'];
      const expected = replayFirst ? [...replay, ...fresh] : [...fresh, ...replay];

      s.drop = true;
      s.start();
      await s.until(() => s.calls.length > 0);
      assert.deepEqual(s.calls[0].ids, expected);
      const saved = s.calls[0].persisted;
      assert.equal(saved.length, 2000);
      assert.ok(expected.every(id => saved.includes(id)));
      assert.ok(!saved.includes('past-0'));
      await s.stop();

      s.drop = false;
      s.start();
      await s.until(() => s.calls.length === 2);
      assert.deepEqual(s.calls[1].ids, expected);
      assert.equal(s.acked.size, 5);
      assert.equal(reactionCount(s), 0);
      assert.equal(s.read('wakes.json'), '');
      assert.equal(s.read('queue/local/inbox/old-job.json'), '');
      assert.equal(records(s).filter(row => row.patch?.status === 'delivered').length, 3);
    }, {agent:true}));
}
