// Run from either checkout: node /path/to/bench/inbox.mjs [messages] [senders] [ms per request] [runs] [drop 0=none 1=inbox+retry 2=first identity]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const { Home } = await import(pathToFileURL('client/home.mjs'));
const { httpFetch } = await import(pathToFileURL('home/net.mjs'));
const A = await import(pathToFileURL('client/aim.mjs'));
const [count = 100, senders = 1, latency = 100, runs = 3, drop = 0] = process.argv.slice(2).map(Number);
assert.ok([count, senders, latency, runs].every(Number.isInteger) && latency >= 0);
assert.ok(count >= 1 && count <= 100 && senders >= 1 && senders <= count && runs >= 1 && [0, 1, 2].includes(drop));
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
let requests;
const server = createServer((req, res) => {
  if (++requests === drop) return req.socket.destroy();
  const data = req.url === '/v2/inbox' ? inbox : identities.get(req.url.split('/').at(-1)).json;
  if (latency) setTimeout(() => res.end(data), latency);
  else res.end(data);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const relay = 'http://127.0.0.1:' + server.address().port;
try {
  for (let i = 0; i < runs; i++) {
    requests = 0;
    const home = new Home({relay, state: {handle: to.handle, device: recipient}, fetchImpl: httpFetch});
    const start = performance.now();
    if (drop === 1) await assert.rejects(home.inbox(), /socket hang up|ECONNRESET/);
    const result = await home.inbox();
    const ms = +(performance.now() - start).toFixed(2);
    assert.deepEqual(result.rejected.map(m => m.id), drop === 2 ? ['m_0'] : []);
    assert.deepEqual(result.messages.map(m => [m.id, m.body.text]),
      messages.slice(drop === 2 ? 1 : 0).map(m => [m.id, 'Message ' + m.id.slice(2)]));
    samples.push({ms, requests, ok: result.messages.length, rejected: result.rejected.length});
  }
} finally {
  server.close();
}
const sorted = samples.map(s => s.ms).sort((a, b) => a - b);
const median_ms = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
console.log(JSON.stringify({count, senders, latency, drop, runs, samples, median_ms}));
