import assert from 'node:assert/strict';
import {subscribe, unsubscribe} from 'node:diagnostics_channel';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {withHome} from '../bench/ack.mjs';

for (const rows of [99, 100]) test(`one live wake behind ${rows} receipts during an HTTPS ACK`, () =>
  withHome(async s => {
    const account = JSON.parse(s.read('secrets/bench.json'));
    s.write('secrets/bench.json', JSON.stringify({...account, account_token:'fixture'}));
    let release;
    s.ackGate = new Promise(resolve => { release = resolve; });
    s.receipts(rows);
    s.start();
    try {
      await s.until(() => s.calls.length === 1);
      const lookups = s.identities;
      s.enqueue('next', {text:'One more message'});
      s.poll();
      // The second read has already taken its snapshot. A free slot can
      // deliver immediately. A full page must wait for the old ACK to succeed.
      await s.until(() => s.identities > lookups);
      if (rows < 100) await s.until(() => s.calls.some(c => c.ids.includes('next')));
      assert.equal(s.polls, 2);
      assert.equal(s.acked.size, 0);
      assert.equal(s.calls.length, rows < 100 ? 2 : 1);
    } finally { release(); }
    await s.until(() => s.acked.size === rows + 1);
    assert.equal(s.polls, rows < 100 ? 2 : 3);
    assert.deepEqual(s.calls.map(c => c.ids), [Array.from({length:rows}, (_, i) => 'r' + i), ['next']]);
    assert.ok(s.calls.every(c => c.ids.every(id => c.persisted.includes(id))));
    await s.until(() => s.read('events.jsonl').includes('direct_message_received'));
    assert.equal(s.read('events.jsonl').split('direct_message_received').length - 1, 1);
    const threads = s.read('threads.jsonl').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(threads.filter(m => m.id === 'next').length, 1);
  }, {tls:true, rows}));

test('an ACK rejected during sender lookup waits for a fresh inbox read', () =>
  withHome(async s => {
    // Hold the first ACK before commit so the fixture can reject it while
    // the second read is still waiting for its delayed directory response.
    let firstAck;
    const capture = ({request, response}) => {
      if (request.url === '/v2/ack') firstAck ??= response;
    };
    subscribe('http.server.request.start', capture);
    try {
      s.ackGate = new Promise(() => {});
      s.receipts(1);
      s.start();
      await s.until(() => s.calls.length === 1);
      s.ackGate = null;
      s.poll();
      await s.until(() => s.identities === 2);
      firstAck.writeHead(429, {'retry-after':'1'}).end('{"error":"busy"}');
      await delay(1100);
      assert.equal(s.polls, 2);
      assert.equal(s.calls.length, 1);
      assert.equal(s.acked.size, 0);
      s.poll();
      await s.until(() => s.acked.has('r0'));
      assert.deepEqual(s.calls.map(c => c.ids), [['r0'], ['r0']]);
    } finally { unsubscribe('http.server.request.start', capture); }
  }, {tls:true, rows:1, delay:200}));

// The fixture holds each selected POST before applying it. Complete the HTTP
// exchange ourselves so neither a broken response nor a 429 implies a commit.
async function interruptAck(s, run) {
  const responses = [];
  const capture = ({request, response}) => {
    if (request.url === '/v2/ack') responses.push(response);
  };
  subscribe('http.server.request.start', capture);
  try {
    s.ackGate = new Promise(() => {});
    await run(async fault => {
      await s.until(() => responses.length > 0);
      const response = responses.shift();
      if (fault === '429') response.writeHead(429, {'retry-after':'1'}).end('{"error":"busy"}');
      else if (fault === 'malformed') response.end('{');
      else if (fault === 'empty') response.end('{}');
      else response.destroy();
      await delay(fault === '429' ? 1100 : 120);
    });
  } finally { unsubscribe('http.server.request.start', capture); }
}

test('a matching full page advances once after retry confirmation, never on an ambiguous reply', () =>
  withHome(s => interruptAck(s, async fail => {
    s.receipts(100);
    s.enqueue('next', {receipt:'delivered', for:'m100'});
    s.start();
    const faults = ['before', 'malformed', 'empty', '429'];
    for (const [i, fault] of faults.entries()) {
      await s.until(() => s.calls.length === i + 1);
      await fail(fault);
      assert.equal(s.acked.size, 0);
      assert.equal(s.polls, i + 1);
      assert.equal(s.calls.length, i + 1);
      if (i === faults.length - 1) s.ackGate = null;
      s.poll();
    }
    await s.until(() => s.acked.size === 101);
    await delay(120);
    assert.equal(s.polls, faults.length + 2);
    assert.deepEqual(s.calls.map(c => c.ids.length), [100, 100, 100, 100, 100, 1]);
    assert.deepEqual(s.calls.at(-1).ids, ['next']);
    assert.ok(s.calls.every(c => c.ids.every(id => c.persisted.includes(id))));
    assert.equal(s.read('threads.jsonl').split('"status":"delivered"').length - 1, 101);
  }), {tls:true, rows:101}));

test('a failed POST during a live wake can advance once when reconnect retries that page', () =>
  withHome(s => interruptAck(s, async fail => {
    s.receipts(100);
    s.start();
    await s.until(() => s.calls.length === 1);
    const priorLookups = s.identities;
    s.enqueue('next', {receipt:'delivered', for:'m100'});
    s.poll();
    await s.until(() => s.identities > priorLookups);
    await fail('before');
    assert.equal(s.calls.length, 1);
    assert.equal(s.polls, 2);
    s.ackGate = null;
    s.disconnect();
    await s.until(() => s.acked.size === 101);
    assert.equal(s.polls, 4);
    assert.deepEqual(s.calls.map(c => c.ids.length), [100, 100, 1]);
    assert.deepEqual(s.calls.at(-1).ids, ['next']);
    assert.equal(s.read('threads.jsonl').split('"status":"delivered"').length - 1, 101);
  }), {tls:true, rows:101}));

for (const committed of [false, true]) {
  test(`one live wake survives a lost full-page ACK ${committed ? 'after' : 'before'} storage`, () =>
    withHome(s => interruptAck(s, async fail => {
      const account = JSON.parse(s.read('secrets/bench.json'));
      s.write('secrets/bench.json', JSON.stringify({...account, account_token:'fixture'}));
      s.receipts(100);
      s.start();
      await s.until(() => s.calls.length === 1);
      const page = s.calls[0].ids, lookups = s.identities;
      s.enqueue('next', {text:'One more message'});
      s.poll();
      await s.until(() => s.identities > lookups); // The wake already saw all 100 old IDs.
      if (committed) for (const id of page) s.acked.add(id);
      s.ackGate = null;
      await fail('disconnect');
      await s.until(() => s.acked.size === 101, 4000); // No second wake or scheduled poll.
      await s.until(() => s.read('events.jsonl').includes('direct_message_received'));
      assert.equal(s.polls, committed ? 3 : 4);
      assert.deepEqual(s.calls.map(c => c.ids), committed ? [page, ['next']] : [page, page, ['next']]);
      assert.ok(s.calls.every(c => c.ids.every(id => c.persisted.includes(id))));
      assert.equal(s.read('events.jsonl').split('direct_message_received').length - 1, 1);
      const threads = s.read('threads.jsonl').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(threads.filter(m => m.id === 'next').length, 1);
      assert.equal(threads.filter(m => m.patch?.status === 'delivered').length, 100);
    }), {tls:true, ackDelay:120}));
}

test('an interrupted full page gets only one fresh read if the retry also drops', () =>
  withHome(s => interruptAck(s, async fail => {
    s.receipts(101);
    s.start();
    await s.until(() => s.calls.length === 1);
    const lookups = s.identities;
    s.poll();
    await s.until(() => s.identities > lookups);
    await fail('before');
    await s.until(() => s.calls.length === 2, 4000);
    await fail('before');
    await delay(900);
    assert.equal(s.polls, 3);
    assert.equal(s.acked.size, 0);
    assert.equal(s.calls.length, 2);
    s.ackGate = null;
    s.poll();
    await s.until(() => s.acked.size === 101);
    assert.equal(s.polls, 5);
    assert.deepEqual(s.calls.map(c => c.ids.length), [100, 100, 100, 1]);
    assert.equal(s.read('threads.jsonl').split('"status":"delivered"').length - 1, 101);
  }), {tls:true, rows:101}));

test('a live wake taking over a dropped ACK probe cannot erase an unverified next row', () =>
  withHome(s => interruptAck(s, async fail => {
    const deferred = () => s.read('events.jsonl').match(/reconnect_verification_deferred|sender_lookup_deferred/g)?.length || 0;
    s.receipts(100);
    s.start();
    await s.until(() => s.calls.length === 1);
    const page = s.calls[0].ids, lookups = s.identities;
    s.enqueue('next', {receipt:'delivered', for:'m100'});
    s.poll();
    await s.until(() => s.identities === 2 * lookups);
    for (const id of page) s.acked.add(id);
    s.ackGate = null;
    await fail('disconnect');
    s.directoryDown = true;
    s.poll(); // A normal wake arrives before the protected 250 ms probe.
    await s.until(() => deferred() || s.calls.length > 1);
    assert.deepEqual(s.calls.map(c => c.ids), [page]);
    await delay(350);
    assert.equal(s.polls, 3);
    s.poll(); // Still unavailable on a later wake.
    await s.until(() => deferred() === 2 || s.calls.length > 1);
    assert.equal(s.calls.length, 1);
    assert.equal(s.acked.has('next'), false);
    assert.equal(JSON.parse(s.read('handled.json')).includes('next'), false);
    s.directoryDown = false;
    s.poll();
    await s.until(() => s.acked.has('next'));
    assert.equal(s.polls, 5);
    assert.deepEqual(s.calls.map(c => c.ids), [page, ['next']]);
    assert.ok(s.calls[1].persisted.includes('next'));
    assert.equal(s.read('threads.jsonl').split('"status":"delivered"').length - 1, 101);
  }), {tls:true, rows:101}));

test('a fresh page after a dropped ACK leaves a failed agent queue write outstanding', () =>
  withHome(s => interruptAck(s, async fail => {
    s.write('queue/local/inbox', 'block the queue directory');
    s.receipts(100);
    s.start();
    await s.until(() => s.calls.length === 1);
    const lookups = s.identities;
    s.enqueue('work', {text:'Please check this'}, 'local');
    s.enqueue('next', {receipt:'delivered', for:'m100'});
    s.poll();
    await s.until(() => s.identities > lookups);
    for (const id of s.calls[0].ids) s.acked.add(id);
    s.ackGate = null;
    await fail('disconnect');
    await s.until(() => s.acked.has('next') && s.read('events.jsonl').includes('error_held'), 4000);
    assert.equal(JSON.parse(s.read('retries.json')).work.count, 1);
    s.enqueue('later', {receipt:'delivered', for:'m101'});
    s.poll();
    await s.until(() => s.acked.has('later'));
    assert.deepEqual(s.calls.slice(1).map(c => c.ids), [['next'], ['later']]);
    assert.equal(s.acked.has('work'), false);
    assert.equal(JSON.parse(s.read('handled.json')).includes('work'), false);
    // The loop guard counts attempts before the adapter writes the queue.
    assert.deepEqual(JSON.parse(s.read('wakes.json')).map(w => w.to), ['local']);
    assert.equal(s.read('queue/local/inbox/work.json'), '');
    const rows = s.read('threads.jsonl').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.filter(r => r.id === 'work').at(-1).patch.status, 'failed');
  }), {tls:true, rows:102, agent:true}));

for (const fault of ['429', 'malformed']) {
  test(`an overlapping full page respects a ${fault} response without automatically retrying`, () =>
    withHome(s => interruptAck(s, async fail => {
      s.receipts(101);
      s.start();
      await s.until(() => s.calls.length === 1);
      const lookups = s.identities;
      s.poll();
      await s.until(() => s.identities > lookups);
      s.ackGate = null;
      await fail(fault);
      await delay(500);
      assert.equal(s.polls, 2);
      assert.equal(s.calls.length, 1);
      assert.equal(s.acked.size, 0);
      s.poll();
      await s.until(() => s.acked.size === 101);
      assert.deepEqual(s.calls.map(c => c.ids.length), [100, 100, 1]);
    }), {tls:true, rows:101}));
}

for (const [rows, committed] of [[99, 0], [100, 1], [100, 100]]) {
  test(`a lost reply after ${committed} of ${rows} commits cannot advance a different page`, () =>
    withHome(s => interruptAck(s, async fail => {
      s.receipts(rows);
      s.start();
      await s.until(() => s.calls.length === 1);
      s.enqueue('next', {receipt:'delivered', for:'m' + rows});
      for (const id of s.calls[0].ids.slice(0, committed)) s.acked.add(id);
      await fail('before');
      assert.equal(s.polls, 1);
      assert.equal(s.calls.length, 1);
      s.ackGate = null;
      s.poll();
      await s.until(() => s.acked.size === rows + 1);
      await delay(120);
      assert.equal(s.polls, 2);
      assert.deepEqual(s.calls.map(c => c.ids.length), [rows, rows - committed + 1]);
      assert.equal(s.calls.at(-1).ids.at(-1), 'next');
      assert.ok(s.calls.every(c => c.ids.every(id => c.persisted.includes(id))));
    }), {tls:true, rows:rows + 1}));
}

test('a persisted retry protects the next page from a directory failure', () =>
  withHome(s => interruptAck(s, async fail => {
    const ids = Array.from({length:100}, (_, i) => 'r' + i);
    s.write('handled.json', JSON.stringify(ids));
    s.receipts(100);
    s.enqueue('next', {receipt:'delivered', for:'m100'});
    s.start();
    await s.until(() => s.calls.length === 1);
    await fail('before');
    let release;
    s.ackGate = new Promise(resolve => { release = resolve; });
    s.poll();
    try {
      await s.until(() => s.calls.length === 2);
      assert.deepEqual(s.calls.map(c => c.ids), [ids, ids]);
      assert.equal(s.polls, 2);
      s.directoryDown = true;
    } finally { release(); }
    await s.until(() => /reconnect_verification_deferred|sender_lookup_deferred/.test(s.read('events.jsonl')));
    assert.equal(s.acked.size, 100);
    assert.equal(s.polls, 3);
    assert.equal(s.calls.length, 2);
    assert.doesNotMatch(s.read('threads.jsonl'), /"status":"delivered"/);
    s.directoryDown = false;
    s.poll();
    await s.until(() => s.acked.size === 101);
    assert.equal(s.polls, 4);
    assert.deepEqual(s.calls.at(-1).ids, ['next']);
    assert.equal(s.read('threads.jsonl').split('"status":"delivered"').length - 1, 1);
  }), {tls:true, rows:101}));
