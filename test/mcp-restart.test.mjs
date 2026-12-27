// Use real HTTP and file reads. Fast-forward only the retry sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mim-restart-'));
  const env = {
    HOME: dir, AIM_HOME_DIR: dir, PATH: dir, AIM_NO_TRACK: '1',
    AIM_RELAY: 'http://127.0.0.1:1', AIM_MCP_AGENT: 'codex'
  };
  const prior = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, value] of prior) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
    rmSync(dir, {recursive: true, force: true});
  });
  const {call} = await import('../home/tools.mjs?' + encodeURIComponent(dir));
  const delays = [];
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    delays.push(ms);
    elapsed += ms;
    return setImmediate(fn);
  });
  async function listen(handler) {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return server.address().port;
  }
  const install = (port, token) => writeFileSync(join(dir, 'api.json'), JSON.stringify({port, token}), {mode: 0o600});
  return {call, delays, listen, install, elapse(ms) { elapsed += ms; }};
}

test('a dropped probe quickly picks up a replacement port and token, sending the tool call once', async t => {
  const {call, delays, listen, install} = await fixture(t);
  const requests = [];
  const replacement = await listen((req, res) => {
    requests.push([req.url, req.headers['x-aim-token']]);
    res.end(JSON.stringify({ok: true, tasks: [{id: 't_latest'}]}));
  });
  const old = await listen((req, res) => {
    requests.push([req.url, req.headers['x-aim-token']]);
    install(replacement, 'new');
    res.destroy();
  });
  install(old, 'old');
  const result = await call('aim_tasks', {});
  assert.deepEqual(result.tasks, [{id: 't_latest'}]);
  assert.deepEqual(requests, [['/api/status', 'old'], ['/api/status', 'new'], ['/api/task/list', 'new']]);
  assert.equal(delays.length, 1);
  assert.ok(delays[0] > 0 && delays[0] < 200, 'first recheck should start within 200 ms');
  // The previous failure must not affect healthy calls.
  await call('aim_tasks', {});
  assert.equal(delays.length, 1);
  assert.deepEqual(requests.slice(3), [['/api/status', 'new'], ['/api/task/list', 'new']]);
});

test('a 401 HEAD probe reaches the home and the tool reads the replacement credentials', async t => {
  const {call, delays, listen, install} = await fixture(t);
  const requests = [];
  const next = await listen((req, res) => {
    requests.push([req.method, req.url, req.headers['x-aim-token']]);
    res.end('{"tasks":[]}');
  });
  const old = await listen((req, res) => {
    requests.push([req.method, req.url, req.headers['x-aim-token']]);
    install(next, 'current');
    res.writeHead(401).end('{"error":"token required"}');
  });
  install(old, 'stale');
  assert.deepEqual(await call('aim_tasks'), {status: 200, tasks: []});
  assert.deepEqual(requests, [['HEAD', '/api/status', 'stale'], ['POST', '/api/task/list', 'current']]);
  assert.deepEqual(delays, []);
});

test('missing homes bypass retries, installed homes keep the full 24 s restart guard', async t => {
  const {call, delays, listen, install} = await fixture(t);
  const context = () => call('aim_context', {include_brain: false});
  assert.match((await context()).note, /not running/);
  assert.deepEqual(delays, []);
  let probes = 0;
  install(await listen((req, res) => {
    probes++;
    res.writeHead(503).end('{}');
  }), 'unavailable');
  assert.match((await context()).note, /not running/);
  assert.equal(delays.reduce((a, b) => a + b), 24000);
  assert.ok(delays.every(d => d > 0 && d <= 2000));
  assert.ok(probes <= 14);
});

test('slow failed probes retain the existing retry cadence', async t => {
  const {call, delays, listen, install, elapse} = await fixture(t);
  install(await listen((req, res) => {
    elapse(2000);
    res.writeHead(503).end('{}');
  }), 'slow');
  assert.match((await call('aim_context', {include_brain: false})).note, /not running/);
  assert.deepEqual(delays, Array(12).fill(2000));
});
