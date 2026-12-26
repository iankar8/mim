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

test('redelivery retries a dropped ACK without toggling a reaction again', () =>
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
  }));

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

test('a full page recovers from repeated dropped ACKs without blocking the next page', () =>
  withHome(async s => {
    s.receipts(101);
    s.drop = true;
    s.start();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await s.until(() => s.calls.length >= attempt);
      assert.equal(s.acked.size, 0);
      if (attempt === 3) s.drop = false;
      s.poll();
    }
    await s.until(() => s.acked.size === 100);
    s.poll();
    await s.until(() => s.acked.size === 101);
    assert.deepEqual(s.calls.map(c => c.ids.length), [100, 100, 100, 100, 1]);
    assert.equal(records(s).filter(row => row.patch?.status === 'delivered').length, 101);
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

test('stalled ACKs release all four HTTP sockets so a queued inbox poll can recover', () =>
  withHome(async s => {
    let release;
    s.ackGate = new Promise(resolve => { release = resolve; });
    try {
      s.receipts(1);
      s.start();
      await s.until(() => s.calls.length === 1);
      for (let i = 1; i < 4; i++) {
        s.enqueue('r' + i, {receipt:'delivered', for:'m' + i});
        s.poll();
        await s.until(() => s.calls.length === i + 1);
      }
      const held = s.calls.slice();
      assert.deepEqual(held.map(c => c.ids), [['r0'], ['r1'], ['r2'], ['r3']]);
      // Leave these four responses blocked. Subsequent requests may succeed.
      s.ackGate = null;
      s.enqueue('r4', {receipt:'delivered', for:'m4'});
      s.poll();
      await s.until(() => s.acked.has('r4') && held.every(c => c.aborted), 29000);
      assert.equal(s.polls, 5);
      assert.ok(held.every(c => !c.end));
      // Some of the four requests may still have been in flight when poll five arrived.
      if (s.acked.size < 5) s.poll();
      await s.until(() => s.acked.size === 5);
      release();
      await s.until(() => held.every(c => c.end));
      assert.equal(records(s).filter(row => row.patch?.status === 'delivered').length, 5);
    } finally { release(); }
  }));
