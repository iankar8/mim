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
