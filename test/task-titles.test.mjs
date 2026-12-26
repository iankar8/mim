import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('local task lists and claimed refreshes use a fresh title snapshot per batch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mim-task-list-'));
  const write = (name, contents) => writeFileSync(join(dir, name), contents, { mode: 0o700 });
  const tasks = [];
  const relay = createServer((req, res) => {
    res.end(JSON.stringify(req.url === '/v2/task/list' ? {tasks} : {ok:true, messages:[], homes:[]}));
  });
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const relayPort = await listen(relay);
  const local = createServer();
  const port = await listen(local);
  await new Promise(resolve => local.close(resolve));

  // Keep both the file and macOS credential backends inside this synthetic fixture.
  const fixture = JSON.stringify({handle:'test', api_token:'local', home:{home_id:'test', home_token:'test', handle:'test', agents:['bench']}});
  mkdirSync(join(dir, 'secrets'));
  write('secrets/bench.json', fixture);
  write('security', `#!/bin/sh
case "$*" in
  *"_phone"*) exit 44;;
  *"find-generic-password"*) echo '${fixture}';;
esac
`);
  write('probe.cjs', `
    const fs = require('node:fs');
    const original = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (String(file).endsWith('/task-titles.json')) fs.appendFileSync('reads', 'x');
      return original.call(this, file, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const reads = () => readFileSync(join(dir, 'reads'), 'utf8').length;
  const child = spawn(process.execPath, ['--require', join(dir,'probe.cjs'), fileURLToPath(new URL('../home/main.mjs', import.meta.url))], {
    cwd:dir, stdio:['ignore','ignore','inherit'],
    env:{PATH:dir, HOME:dir, AIM_HOME_DIR:dir, AIM_KEY_NS:'bench', AIM_PORT:String(port),
      AIM_RELAY:'http://127.0.0.1:'+relayPort, AIM_AGENTS:'bench', AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1',
      AIM_SELFTEST:'0', AIM_NO_MCP_AUTOCONFIG:'1', AIM_PROJECTS_IDLE_SYNC:'0', AIM_IDLE_QUEUE:'0'}
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    relay.closeAllConnections();
    relay.close();
    rmSync(dir, {recursive:true, force:true});
  });
  const api = async (route, body) => {
    const response = await fetch('http://127.0.0.1:'+port+'/api/'+route, {
      headers:{'x-aim-token':'local'}, ...(body && {method:'POST', body:JSON.stringify(body)})
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const until = async fn => {
    for (let i=0; i<300; i++) {
      assert.equal(child.exitCode, null);
      if (await fn()) return;
      await wait(40);
    }
    assert.fail('daemon did not reach expected state');
  };
  await until(() => api('tray').catch(() => false));
  write('reads', '');
  write('task-titles.json', '{"a":"first"}');
  write('task-meta.json', '{"a":{"defer":"idle"}}');
  mkdirSync(join(dir,'queue/bench/tasks/seen'), {recursive:true});
  write('queue/bench/tasks/a.json', '{"title":"overridden"}');
  write('queue/bench/tasks/b.json', '{"title":"queued"}');
  write('queue/bench/tasks/seen/c.json', '{"title":"seen"}');
  const list = async () => (await api('task/list', {})).tasks;
  assert.deepEqual(await list(), []);
  assert.equal(reads(), 0);
  for (const id of ['a','b','c','d']) tasks.push({id, to_agent:'bench', state:id==='d'?'open':'claimed', claimed_by:'bench', lease_until:123});
  const rows = await list();
  assert.deepEqual(rows.map(row=>row.title), ['first','queued','seen',null]);
  assert.equal(rows[0].defer, 'idle');
  assert.equal(reads(), 1);
  await api('task/rename', {id:'a', title:'renamed'});
  write('reads', '');
  assert.equal((await list())[0].title, 'renamed');
  assert.equal(reads(), 1);
  write('task-titles.json', '{"a":"external"}');
  await api('task/close', {id:'d'});
  await until(async () => (await api('tray')).working.length === 3);
  assert.deepEqual((await api('tray')).working.map(row=>row.task), ['external','queued','seen']);
  assert.equal(reads(), 2);
});
