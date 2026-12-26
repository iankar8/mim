// From either revision's checkout, run: node /path/to/bench/mcp-restart.mjs [ready-after-ms ...]
// -2 means no installation, -1 an unavailable home, 0 an already running daemon.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'mim-restart-'));
Object.assign(process.env, {
  HOME: dir, AIM_HOME_DIR: dir, PATH: dir, AIM_NO_TRACK: '1',
  AIM_RELAY: 'http://127.0.0.1:1', AIM_MCP_AGENT: 'codex'
});
const file = join(dir, 'api.json');
const install = (port, token) => writeFileSync(file, JSON.stringify({port, token}), {mode: 0o600});
const clients = Number(process.env.CLIENTS || 1);
const cases = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [0, 35, 60, 120, 2250, -1, -2];
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
let attempts, reads, readyAt;
const old = http.createServer((req, res) => {
  assert.equal(req.headers['x-aim-token'], 'old');
  assert.equal(req.url, '/api/status');
  attempts++;
  if (process.env.DROP) res.destroy();
  else res.writeHead(503).end('{}');
});
const home = http.createServer((req, res) => {
  assert.equal(req.headers['x-aim-token'], 'replacement');
  if (req.url === '/api/task/list') reads++;
  res.end(JSON.stringify({ok: true, tasks: [{id: 'latest', state: 'open'}], messages: []}));
});
try {
  const {call} = await import(pathToFileURL(resolve('home/tools.mjs')));
  const oldPort = await listen(old), newPort = await listen(home);
  for (const delay of cases) {
    attempts = reads = 0;
    readyAt = null;
    if (delay === -2) rmSync(file, {force: true});
    else if (delay === 0) install(newPort, 'replacement');
    else install(oldPort, 'old');
    const start = performance.now();
    if (delay > 0) setTimeout(() => {
      install(newPort, 'replacement');
      readyAt = performance.now() - start;
    }, delay);
    const results = await Promise.all(Array.from({length: clients}, () => call('aim_context', {include_brain: false})));
    const ms = performance.now() - start;
    assert.equal(reads, delay >= 0 ? clients : 0);
    for (const v of results) {
      assert.equal(v.ok, true);
      if (delay < 0) assert.match(v.note, /not running/);
      else assert.equal(v.tasks_open[0]?.id, 'latest');
    }
    if (delay === -1) assert.ok(ms >= 24000);
    console.log(JSON.stringify({delay, clients, attempts, reads, readyAt, ms}));
  }
} finally {
  old.close(); home.close();
  rmSync(dir, {recursive: true, force: true});
}
