import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import sync, {mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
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
  const read = fs.readFile, rename = fs.rename, stat = sync.statSync;
  t.after(() => {
    fs.readFile = read;
    fs.rename = rename;
    sync.statSync = stat;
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

test('overlapping task reads share a file budget and keep directory order past a slow read', {timeout: 5000}, async t => {
  const {call, queue, intercept} = await fixture(t);
  mkdirSync(queue('tasks'), {recursive: true});
  for (let i = 0; i < 200; i++) {
    writeFileSync(queue('tasks', i + '.json'), JSON.stringify({id: String(i), own: false}));
  }
  const expected = readdirSync(queue('tasks')).map(f => ({id: f.slice(0, -5), own: false}));
  const started = Promise.withResolvers(), unblock = Promise.withResolvers();
  // Simulate failed moves so both callers can check the same complete input.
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
  }, async () => { throw Object.assign(new Error('Unavailable archive'), {code: 'EIO'}); });
  const initial = call('aim_inbox');
  await started.promise;
  try {
    const second = await call('aim_wait');
    assert.equal(second.ready, true);
    assert.deepEqual(second.new_tasks, expected);
    assert.deepEqual(second.waiting, []);
    assert.equal(second.recent_thread[0].id, 'recent');
  } finally {
    unblock.resolve();
  }
  assert.deepEqual((await initial).new_tasks, expected);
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

test('tasks changed during the scan stay pending in order, including a Run now with the same ID', {timeout: 5000}, async t => {
  const {call, queue, intercept} = await fixture(t);
  const dir = queue('tasks');
  mkdirSync(dir, {recursive: true});
  const save = (id, title) => writeFileSync(join(dir, id + '.json'), JSON.stringify({id, title}));
  const ids = Array.from({length: 50}, (_, i) => 't_' + String(i).padStart(8, '0'));
  for (const id of ids) save(id, 'original');
  const first = ids[0], last = ids.at(-1);
  const captured = Promise.withResolvers(), blocked = Promise.withResolvers(), resume = Promise.withResolvers();
  let hold = true;
  intercept(async (read, file, ...args) => {
    const data = await read(file, ...args);
    if (file === join(dir, first + '.json')) captured.resolve();
    if (hold && file === join(dir, last + '.json')) {
      hold = false;
      blocked.resolve();
      await resume.promise;
    }
    return data;
  });
  const initial = call('aim_inbox');
  try {
    await Promise.all([captured.promise, blocked.promise]);
    assert.deepEqual(readdirSync(dir), ids.map(id => id + '.json'));
    save(first, 'reissued first');
    save(last, 'reissued last');
  } finally {
    resume.resolve();
  }
  assert.deepEqual((await initial).new_tasks, ids.map(id => ({id, title: 'original'})));
  assert.deepEqual((await call('aim_inbox')).new_tasks, [
    {id: first, title: 'reissued first'}, {id: last, title: 'reissued last'}
  ]);
  assert.deepEqual((await call('aim_inbox')).new_tasks, []);
});

test('a failed task recheck cannot move a newer task into seen', async t => {
  const {call, queue, intercept} = await fixture(t);
  const file = queue('tasks', 't1.json');
  mkdirSync(queue('tasks'), {recursive: true});
  writeFileSync(file, JSON.stringify({id: 't1', title: 'first'}));
  let reads = 0;
  intercept(async (read, path, ...args) => {
    if (path === file && ++reads === 2) throw Object.assign(new Error('Read failed'), {code: 'EIO'});
    const data = await read(path, ...args);
    if (path === file && reads === 1) writeFileSync(file, JSON.stringify({id: 't1', title: 'new'}));
    return data;
  });
  assert.deepEqual((await call('aim_inbox')).new_tasks, [{id: 't1', title: 'first'}]);
  assert.deepEqual(readdirSync(queue('tasks', 'seen')), []);
  assert.deepEqual((await call('aim_inbox')).new_tasks, [{id: 't1', title: 'new'}]);
});

for (const gate of ['delayed snapshot', 'stalled earlier check']) {
  test('a reissue survives a ' + gate + ' at the end of eight tasks', {timeout: 5000}, async t => {
    const {call, queue, intercept} = await fixture(t);
    const ids = Array.from({length: 8}, (_, i) => 't_0000000' + i);
    const file = id => queue('tasks', id + '.json');
    const first = file(ids[0]), last = file(ids.at(-1));
    const original = ids.map(id => ({id, title: 'first'}));
    const latest = {id: ids.at(-1), title: 'final'};
    mkdirSync(queue('tasks'), {recursive: true});
    for (const row of original) writeFileSync(file(row.id), JSON.stringify(row));
    let replaced = false, frontReads = 0, lastReads = 0;
    const captured = Promise.withResolvers();
    function replace() {
      if (replaced) return;
      replaced = true;
      writeFileSync(last, JSON.stringify(latest));
    }
    intercept(async (read, path, ...args) => {
      const snapshot = await read(path, ...args);
      if (path === last && ++lastReads === 2) {
        captured.resolve();
        if (gate === 'delayed snapshot') replace();
      }
      if (path === first && ++frontReads === 2 && gate === 'stalled earlier check') {
        await captured.promise;
        replace();
      }
      return snapshot;
    }, async (move, path, dest) => {
      // Without a speculative second read the writer arrives at the move boundary.
      if (path === first && gate === 'stalled earlier check') replace();
      await move(path, dest);
      if (path === last) replace();
    });
    assert.deepEqual((await call('aim_inbox')).new_tasks, original);
    assert.equal(replaced, true);
    assert.deepEqual((await call('aim_inbox')).new_tasks, [latest]);
    assert.deepEqual((await call('aim_inbox')).new_tasks, []);
  });
}

test('a failed final metadata check leaves only the affected task pending', async t => {
  const {call, queue} = await fixture(t);
  const target = queue('tasks', 't1.json');
  mkdirSync(queue('tasks'), {recursive: true});
  const tasks = [{id: 't1'}, {id: 't2'}];
  for (const row of tasks) writeFileSync(queue('tasks', row.id + '.json'), JSON.stringify(row));
  const original = sync.statSync;
  let failed = false;
  sync.statSync = (path, ...args) => {
    if (!failed && path === target) {
      failed = true;
      throw Object.assign(new Error('Stat failed'), {code: 'EIO'});
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  assert.deepEqual((await call('aim_inbox')).new_tasks, tasks);
  assert.equal(failed, true);
  assert.deepEqual(readdirSync(queue('tasks', 'seen')), ['t2.json']);
  assert.deepEqual((await call('aim_inbox')).new_tasks, [tasks[0]]);
  assert.deepEqual((await call('aim_inbox')).new_tasks, []);
});

test('ordinary replies, reactions and retry notices keep their original scan and follow-up order', async t => {
  const {call, queue, intercept} = await fixture(t);
  const dir = queue('replies');
  mkdirSync(dir, {recursive: true});
  const file = i => join(dir, String(i).padStart(2, '0') + '.json');
  const texts = ['First reply', '👀', '[MIM] Retrying…'];
  const originals = new Map();
  const changed = new Set();
  for (let i = 0; i < 50; i++) {
    const row = {id: 'r' + i, in_reply_to: String(i).padStart(2, '0'), text: texts[i] || 'other'};
    if (i === 2) row.retrying = true;
    writeFileSync(file(i), JSON.stringify(row));
    if (i < 3) originals.set(file(i), row);
  }
  function replace(path) {
    if (!originals.has(path) || changed.has(path)) return;
    changed.add(path);
    const row = originals.get(path);
    writeFileSync(path, JSON.stringify({id: row.id + '-final', in_reply_to: row.in_reply_to, text: 'Final'}));
  }
  const readFirst = new Set();
  intercept(async (read, path, ...args) => {
    // If later files start in a second wave, the next reply can arrive before
    // the first is archived. Otherwise deliver it just after that move.
    if (path === file(49)) for (const key of readFirst) replace(key);
    const data = await read(path, ...args);
    if (originals.has(path)) readFirst.add(path);
    return data;
  }, async (rename, path, dest) => {
    await rename(path, dest);
    replace(path);
  });
  const first = await call('aim_inbox');
  assert.equal(first.replies_to_you.length, 50);
  assert.deepEqual(first.replies_to_you.slice(0, 3), [...originals.values()]);
  assert.deepEqual((await call('aim_inbox')).replies_to_you.map(r => r.id), ['r0-final', 'r1-final', 'r2-final']);
  assert.deepEqual((await call('aim_inbox')).replies_to_you, []);
});
