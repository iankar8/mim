// node /path/to/bench/inbox.mjs [messages] [senders] [ms per request] [runs] [drop] [--legacy]
// 0=none 1=inbox+retry 2=first identity 3=all identities reset 4=HTTP 429 5=HTTP 503
// Add --legacy when benchmarking a checkout that rejects dropped lookups.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const { Home } = await import(pathToFileURL('client/home.mjs'));
const { httpFetch } = await import(pathToFileURL('home/net.mjs'));
const A = await import(pathToFileURL('client/aim.mjs'));
const [count = 100, senders = 1, latency = 100, runs = 3, drop = 0] = process.argv.slice(2).map(Number);
const legacy = process.argv.includes('--legacy');
assert.ok([count, senders, latency, runs].every(Number.isInteger) && latency >= 0);
assert.ok(count >= 1 && count <= 100 && senders >= 1 && senders <= count && runs >= 1 && [0, 1, 2, 3, 4, 5].includes(drop));
await A.ready;
const recipient = A.newDevice(), to = {handle: 'bob', agent: 'codex'};
const identities = new Map(), messages = [];
for (let i = 0; i < senders; i++) {
  const handle = 'alice' + i, home_id = 'h' + i, device = A.newDevice(), identity = A.newIdentity();
  const cert = A.certify(identity, {handle, home_id, sign_key: device.sign_pub, box_key: device.box_pub, agents: ['claude']});
  identities.set(handle, {device, home_id, json: JSON.stringify({identity_key: identity.pub, homes: [{home_id, cert}]})});
}
for (let i = 0; i < count; i++) {
  const handle = 'alice' + (i % senders), {device, home_id} = identities.get(handle);
  const envelope = A.seal(device, {handle, agent: 'claude', home: home_id}, to, recipient.box_pub, {text: 'Message ' + i});
  messages.push({id: 'm_' + i, from_handle: handle, from_home: home_id, to_agent: to.agent, envelope});
}
const inbox = JSON.stringify({messages});
const samples = [];
let requests, retry;
const server = createServer((req, res) => {
  if (++requests === drop && drop <= 2) return req.socket.destroy();
  const lookup = req.url !== '/v2/inbox';
  const respond = () => {
    if (!retry && drop === 3 && lookup) return req.socket.destroy();
    if (!retry && drop >= 4 && lookup) return res.writeHead(drop === 4 ? 429 : 503).end('{}');
    res.end(lookup ? identities.get(req.url.split('/').at(-1)).json : retry || inbox);
  };
  if (latency) setTimeout(respond, latency);
  else respond();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const relay = 'http://127.0.0.1:' + server.address().port;
try {
  for (let i = 0; i < runs; i++) {
    requests = 0;
    retry = null;
    const home = new Home({relay, state: {handle: to.handle, device: recipient}, fetchImpl: httpFetch});
    const start = performance.now();
    if (drop === 1) await assert.rejects(home.inbox(), /socket hang up|ECONNRESET/);
    const result = await home.inbox();
    const ms = +(performance.now() - start).toFixed(2);
    const affected = m => drop >= 3 || (drop === 2 && legacy && m.id === 'm_0');
    const failed = messages.filter(affected);
    const expected = rows => rows.map(m => [m.id, 'Message ' + m.id.slice(2)]);
    const opened = rows => rows.map(m => [m.id, m.body.text]);
    assert.deepEqual(result.rejected.map(m => m.id), legacy ? failed.map(m => m.id) : []);
    assert.deepEqual(result.deferred ?? [], legacy ? [] : failed.map(m => m.id));
    assert.deepEqual(opened(result.messages), expected(messages.filter(m => !affected(m))));
    const sample = {ms, requests, ok: result.messages.length, rejected: result.rejected.length, deferred: result.deferred?.length ?? 0};
    if (!legacy && failed.length) {
      // One inbox request, one lookup per sender, and at most one socket retry across the page.
      assert.equal(requests, 1 + senders + (drop === 3 ? 1 : 0));
      retry = JSON.stringify({messages: failed});
      const retryStart = performance.now();
      const next = await home.inbox();
      sample.retry_ms = +(performance.now() - retryStart).toFixed(2);
      sample.retry_requests = requests - sample.requests;
      assert.deepEqual(next.rejected, []);
      assert.deepEqual(next.deferred, []);
      assert.deepEqual(opened(next.messages), expected(failed));
    }
    samples.push(sample);
  }
} finally {
  server.close();
}
const sorted = samples.map(s => s.ms).sort((a, b) => a - b);
const median_ms = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
console.log(JSON.stringify({count, senders, latency, drop, runs, legacy, samples, median_ms}));
