import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const id = i => '11111111-abcd-4000-8000-' + String(i).padStart(12, '0');
const burst = fn => Promise.all(Array.from({length: 20}, (_, i) => fn(i)));

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mim-recent-'));
  const old = {HOME: process.env.HOME, AIM_HOME_DIR: process.env.AIM_HOME_DIR};
  process.env.HOME = dir;
  process.env.AIM_HOME_DIR = join(dir, '.aim2');
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, {recursive: true, force: true});
  });
  // The adapter captures AIM_HOME_DIR at import time.
  const {listRecentSessionsAsync: recent, setBinding} = await import('../home/adapters.mjs?' + encodeURIComponent(dir));
  return {dir, recent, setBinding};
}

function sessions(dir, count) {
  const root = join(dir, '.codex', 'sessions');
  mkdirSync(root, {recursive: true});
  const index = ['{"thread_name": broken'];
  for (let i = 1; i <= count; i++) {
    index.push(JSON.stringify({id: id(i), thread_name: 'Title ' + i}));
    const file = join(root, 'rollout-' + id(i) + '.jsonl');
    writeFileSync(file, 'bad line\n{"type":"session_meta","payload":{"cwd":"/test/demo"}}\n');
    utimesSync(file, 1000 + i, 1000 + i);
  }
  writeFileSync(join(dir, '.codex', 'session_index.jsonl'), index.join('\n'));
  return root;
}

function spy(t, method, fn = fs[method]) {
  const mock = t.mock.method(fs, method, fn);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return mock.mock;
}

test('short results share the requested scan, including prefixed agents and smaller limits', async t => {
  const {dir, recent} = await fixture(t);
  sessions(dir, 2);
  const reads = spy(t, 'readFile');
  const rows = await burst(i => recent(i % 2 ? 'work_codex' : 'codex', i % 2 ? 1 : 8));
  for (const [i, list] of rows.entries()) {
    assert.deepEqual(list.map(s => s.label), i % 2 ? ['Title 2'] : ['Title 2', 'Title 1']);
    assert.equal(list[0].folder, 'demo');
  }
  assert.notEqual(rows[0], rows[2]);
  assert.deepEqual(await recent('codex'), rows[0]);
  assert.equal(reads.callCount(), 1);
});

test('a burst of wider requests behind a cold narrow scan shares one follow-up', async t => {
  const {dir, recent} = await fixture(t);
  sessions(dir, 4);
  const reads = spy(t, 'readFile');
  const rows = await burst(i => recent('codex', i === 0 ? 1 : 8));
  assert.deepEqual(rows[0].map(s => s.id), [id(4)]);
  for (const list of rows.slice(1)) assert.deepEqual(list.map(s => s.id), [4,3,2,1].map(id));
  assert.equal(reads.callCount(), 2);
});

test('after expiry a smaller scan cannot satisfy a wider request, and only one wider scan runs', async t => {
  const {dir, recent} = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const reads = spy(t, 'readFile');
  sessions(dir, 0);
  assert.deepEqual(await burst(() => recent('codex')), Array.from({length: 20}, () => []));
  const emptyScans = reads.callCount();
  sessions(dir, 9);
  now += 24999;
  assert.deepEqual(await recent('codex'), []);
  now++;
  const rows = await burst(i => recent('codex', i === 0 ? 1 : 8));
  assert.deepEqual(rows[0].map(s => s.id), [id(9)]);
  for (const list of rows.slice(1)) assert.deepEqual(list.map(s => s.id), [9,8,7,6,5,4,3,2].map(id));
  assert.equal(emptyScans, 1);
  assert.equal(reads.callCount(), 3);
});

test('same-agent requests from different homes stay separate, missing roots retry on the next call', async t => {
  const {dir, recent} = await fixture(t);
  const other = join(dir, 'other');
  sessions(dir, 1);
  sessions(other, 2);
  const dirs = spy(t, 'readdir');
  const first = recent('codex');
  process.env.HOME = other;
  const rest = await burst(() => Promise.all([recent('codex'), recent('claude'), recent('agy')]));
  assert.deepEqual((await first).map(s => s.id), [id(1)]);
  for (const [codex, claude, agy] of rest) {
    assert.deepEqual(codex.map(s => s.id), [id(2), id(1)]);
    assert.deepEqual([claude, agy], [[], []]);
  }
  assert.equal(dirs.callCount(), 4);
  const project = join(other, '.claude', 'projects', 'demo');
  mkdirSync(project, {recursive: true});
  writeFileSync(join(project, id(4) + '.jsonl'), '{"customTitle":"Recovered"}');
  assert.equal((await recent('claude'))[0].label, 'Recovered');
});

for (const method of ['readFile', 'readdir', 'stat', 'open']) {
  test('one transient ' + method + ' failure does not give every reader a partial list', async t => {
    const {dir, recent} = await fixture(t);
    sessions(dir, 1);
    const original = fs[method];
    let fail = true;
    const reads = spy(t, method, async (...args) => {
      if (!fail) return original(...args);
      fail = false;
      throw Object.assign(new Error('transient'), {code: 'EIO'});
    });
    const rows = await burst(() => recent('codex'));
    for (const [item] of rows) {
      assert.equal(item?.label, 'Title 1');
      assert.equal(item.folder, 'demo');
    }
    assert.deepEqual(await recent('codex'), rows[0]);
    assert.equal(reads.callCount(), 2);
  });
}

test('a persistent disk error costs at most one extra read across the scan', async t => {
  const {dir, recent} = await fixture(t);
  sessions(dir, 4);
  const stats = spy(t, 'stat', async () => {
    throw Object.assign(new Error('unavailable'), {code: 'EIO'});
  });
  const rows = await burst(() => recent('codex'));
  for (const list of rows) assert.deepEqual(list, []);
  assert.equal(stats.callCount(), 5);
});

test('a rejected scan releases its slot so a subsequent read can succeed', async t => {
  const {dir, recent} = await fixture(t);
  sessions(dir, 1);
  const read = fs.readdir;
  let fail = true;
  const dirs = spy(t, 'readdir', async (...args) => {
    if (!fail) return read(...args);
    fail = false;
    return [{name: 'broken', isDirectory() { throw new Error('synthetic scan failure'); }}];
  });
  await Promise.all([assert.rejects(recent('codex'), /synthetic/), assert.rejects(recent('codex'), /synthetic/)]);
  assert.equal((await recent('codex'))[0].id, id(1));
  assert.equal(dirs.callCount(), 2);
});

test('rebinding while a scan is pending refreshes waiting readers and protects the newer cache', async t => {
  const {dir, recent, setBinding} = await fixture(t);
  const root = sessions(dir, 1);
  writeFileSync(join(root, id(2) + '.jsonl'), '{"type":"response_item","payload":{"role":"user","content":[{"text":"AIM health check"}]}}');
  const read = fs.readdir;
  let started, release;
  const ready = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  const dirs = spy(t, 'readdir', async (...args) => {
    if (args[0] === root && started) {
      started(); started = null;
      await paused;
    }
    return read(...args);
  });
  const reads = spy(t, 'readFile');
  const old = recent('codex');
  await ready;
  const waiting = recent('codex');
  setBinding('codex', id(2));
  const fresh = recent('codex');
  try {
    assert.equal(reads.callCount(), 2);
    assert.equal((await fresh)[0].id, id(2));
  } finally {
    release();
    await Promise.all([old, waiting, fresh]);
  }
  assert.deepEqual(await old, await fresh);
  assert.deepEqual(await waiting, await fresh);
  assert.deepEqual(await recent('codex'), await fresh);
  assert.equal(dirs.callCount(), 2);
});
