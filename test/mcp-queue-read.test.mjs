import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'mim-queue-'));
  const env = {HOME: home, AIM_HOME_DIR: home, AIM_MCP_AGENT: 'test', PATH: home, AIM_RELAY: 'http://127.0.0.1:1'};
  const prior = Object.keys(env).map(k => [k, process.env[k]]);
  Object.assign(process.env, env);
  const server = createServer((req, res) => {
    assert.equal(req.headers['x-aim-token'], 'fixture');
    assert.ok(['/api/status', '/api/wait', '/api/threads/test?limit=5'].includes(req.url));
    res.end(JSON.stringify({ready: true, messages: [{id: 'recent', text: 'hello'}]}));
  });
  const read = fs.readFile, rename = fs.rename;
  t.after(() => {
    fs.readFile = read;
    fs.rename = rename;
    syncBuiltinESMExports();
    server.close();
    for (const [key, val] of prior) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(home, {recursive: true, force: true});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(join(home, 'api.json'), JSON.stringify({port: server.address().port, token: 'fixture'}));
  const {call} = await import('../home/tools.mjs?' + encodeURIComponent(home));
  const queue = (...parts) => join(home, 'queue', 'test', ...parts);
  function intercept(fn, move) {
    fs.readFile = (...args) => fn(read, ...args);
    if (move) fs.rename = (...args) => move(rename, ...args);
    syncBuiltinESMExports();
  }
  return {call, queue, intercept};
}

test('overlapping inbox reads share a file budget and keep directory order past a slow read', {timeout: 5000}, async t => {
  const {call, queue, intercept} = await fixture(t);
  mkdirSync(queue('inbox'), {recursive: true});
  for (let i = 0; i < 200; i++) {
    writeFileSync(queue('inbox', i + '.json'), JSON.stringify({id: String(i), own: false}));
  }
  const expected = readdirSync(queue('inbox')).map(f => ({id: f.slice(0, -5), own: false}));
  const started = Promise.withResolvers(), unblock = Promise.withResolvers();
  let active = 0, peak = 0, first = true;
  intercept(async (read, ...args) => {
    peak = Math.max(peak, ++active);
    try {
      if (first) {
        first = false;
        started.resolve();
        await unblock.promise;
      }
      return await read(...args);
    } finally {
      active--;
    }
  });
  const initial = call('aim_inbox');
  await started.promise;
  try {
    const second = await call('aim_wait');
    assert.equal(second.ready, true);
    assert.deepEqual(second.waiting, expected);
    assert.deepEqual(second.new_tasks, []);
    assert.equal(second.recent_thread[0].id, 'recent');
  } finally {
    unblock.resolve();
  }
  assert.deepEqual((await initial).waiting, expected);
  assert.equal(active, 0);
  assert.ok(peak <= 8, 'peak concurrent reads: ' + peak);
});

test('only parsed replies and tasks move to seen, with later arrivals left for the next call', async t => {
  const {call, queue, intercept} = await fixture(t);
  for (const kind of ['replies', 'tasks']) {
    mkdirSync(queue(kind), {recursive: true});
    writeFileSync(queue(kind, 'broken.json'), '{');
    writeFileSync(queue(kind, 'null.json'), 'null');
    writeFileSync(queue(kind, 'other.tmp'), '{}');
  }
  const reply = {id: 'r1', in_reply_to: 'm1', text: 'reply', own: false};
  const task = {id: 't1', text: 'untrusted', flagged: true, reasons: ['flag']};
  writeFileSync(queue('replies', 'm1.json'), JSON.stringify(reply));
  writeFileSync(queue('tasks', 't1.json'), JSON.stringify(task));
  writeFileSync(queue('tasks', 'gone.json'), '{"id":"gone"}');
  intercept((read, file, ...args) => {
    if (file === queue('tasks', 'gone.json')) {
      rmSync(file);
      writeFileSync(queue('tasks', 'later.json'), '{"id":"later"}');
    }
    return read(file, ...args);
  });
  const first = await call('aim_inbox');
  assert.deepEqual(first.waiting, []);
  assert.deepEqual(first.replies_to_you, [reply]);
  assert.deepEqual(first.new_tasks, [task]);
  assert.deepEqual(readdirSync(queue('replies', 'seen')), ['m1.json']);
  assert.deepEqual(readdirSync(queue('tasks', 'seen')), ['t1.json']);
  const second = await call('aim_inbox');
  assert.deepEqual(second.new_tasks, [{id: 'later'}]);
  assert.deepEqual(second.replies_to_you, []);
  for (const kind of ['replies', 'tasks']) {
    assert.deepEqual(readdirSync(queue(kind)).sort(), ['broken.json', 'null.json', 'other.tmp', 'seen']);
  }
});

test('retry notices cannot hide completed replacements during the scan or rename', async t => {
  const {call, queue, intercept} = await fixture(t);
  const dir = queue('replies');
  const file = key => join(dir, key + '.json');
  const reply = (key, id) => JSON.stringify({in_reply_to: key, id, retrying: id === 'retry'});
  mkdirSync(dir, {recursive: true});
  for (let i = 0; i < 50; i++) {
    const key = String(i).padStart(2, '0');
    writeFileSync(file(key), reply(key, ['00', '15', '49'].includes(key) ? 'retry' : 'ordinary'));
  }
  const reads = new Map();
  intercept(async (read, path, ...args) => {
    const data = await read(path, ...args);
    reads.set(path, (reads.get(path) || 0) + 1);
    if (reads.get(path) === 1) {
      if (path === file('00')) writeFileSync(path, reply('00', 'finished'));
      if (path === file('15')) writeFileSync(path, '{');
    }
    return data;
  }, (rename, path, dest) => {
    if (path === file('49')) writeFileSync(path, reply('49', 'finished'));
    return rename(path, dest);
  });
  const {replies_to_you} = await call('aim_inbox');
  assert.equal(replies_to_you.length, 49);
  assert.equal(replies_to_you.filter(r => r.id === 'ordinary').length, 47);
  assert.deepEqual(replies_to_you.filter(r => r.id === 'finished').map(r => r.in_reply_to), ['00', '49']);
  assert.equal(reads.get(file('10')), 1);
  assert.deepEqual(readdirSync(dir).sort(), ['15.json', 'seen']);
  writeFileSync(file('15'), reply('15', 'later'));
  assert.deepEqual((await call('aim_inbox')).replies_to_you.map(r => r.id), ['later']);
});
