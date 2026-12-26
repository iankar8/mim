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
  const old = {HOME: process.env.HOME, AIM_HOME_DIR: process.env.AIM_HOME_DIR, AIM_AGENTS: process.env.AIM_AGENTS};
  process.env.HOME = dir;
  process.env.AIM_AGENTS = 'codex';
  process.env.AIM_HOME_DIR = join(dir, '.aim2');
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, {recursive: true, force: true});
  });
  // The adapter captures AIM_HOME_DIR at import time.
  const {listRecentSessionsAsync: recent, setBinding, adapters} = await import('../home/adapters.mjs?' + encodeURIComponent(dir));
  return {dir, recent, setBinding, codex: adapters.codex};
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

function failReads(t, method, code, count, matches = () => true) {
  const original = fs[method];
  return spy(t, method, async (...args) => {
    if (matches(...args) && count > 0) {
      count--;
      throw Object.assign(new Error('transient'), {code});
    }
    return original(...args);
  });
}

for (const [method, code] of [
  ['readFile', 'EIO'], ['readdir', 'EIO'], ['stat', 'EIO'], ['open', 'EIO'],
  ['readdir', 'EMFILE'], ['readdir', 'ENFILE'],
]) {
  test('one ' + method + ' ' + code + ' failure does not give every reader a partial list', async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    sessions(dir, 1);
    setBinding('codex', 'auto');
    const reads = failReads(t, method, code, 1);
    const rows = await burst(() => recent('codex'));
    for (const [item] of rows) {
      assert.equal(item?.label, 'Title 1');
      assert.equal(item.folder, 'demo');
    }
    assert.deepEqual(await recent('codex'), rows[0]);
    assert.equal(await codex.threadAsync(), id(1));
    assert.equal(reads.callCount(), 2);
  });
}

test('a persistent disk error costs at most one extra read across the scan', async t => {
  const {dir, recent} = await fixture(t);
  sessions(dir, 4);
  const stats = failReads(t, 'stat', 'EIO', Infinity);
  const rows = await burst(() => recent('codex'));
  for (const list of rows) assert.deepEqual(list, []);
  assert.equal(stats.callCount(), 5);
  await burst(() => recent('codex'));
  assert.equal(stats.callCount(), 10);
});

for (const code of ['EIO', 'EMFILE', 'ENFILE']) {
  for (const mode of ['automatic', 'list']) {
    test('all shared ' + mode + ' readers recover after two root ' + code + ' errors', async t => {
      const {dir, recent, setBinding, codex} = await fixture(t);
      sessions(dir, 2);
      setBinding('codex', 'auto');
      const indexes = spy(t, 'readFile');
      const reads = failReads(t, 'readdir', code, 2);
      if (mode === 'automatic') {
        for (const sid of await burst(() => codex.threadAsync())) assert.equal(sid, id(2));
      } else {
        for (const list of await burst(() => recent('codex'))) assert.deepEqual(list.map(s => s.id), [id(2), id(1)]);
      }
      assert.equal(await codex.threadAsync(), id(2));
      assert.equal(reads.callCount(), 3);
      assert.equal(indexes.callCount(), 1);
    });
  }

  for (const [callers, attempts] of [[1, 2], [20, 4]]) {
    test('exhausted ' + code + ' leaves no empty cache entry, readers=' + callers, async t => {
      const {dir, recent, setBinding, codex} = await fixture(t);
      sessions(dir, 2);
      setBinding('codex', 'auto');
      const reads = failReads(t, 'readdir', code, attempts);
      const lists = await Promise.all(Array.from({length: callers}, () => recent('codex')));
      for (const list of lists) assert.deepEqual(list, []);
      assert.equal(reads.callCount(), attempts);
      for (const sid of await burst(() => codex.threadAsync())) assert.equal(sid, id(2));
      assert.equal(reads.callCount(), attempts + 1);
      for (const list of await burst(() => recent('codex'))) assert.deepEqual(list.map(s => s.id), [id(2), id(1)]);
      assert.equal(await codex.threadAsync(), id(2));
      assert.equal(reads.callCount(), attempts + 2);
    });
  }
}

for (const [code, count] of [['EIO', 2], ['EACCES', 1], ['EPERM', 1]]) {
  test(code + ' on the newest file cannot pin later readers to the older session', async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    sessions(dir, 2);
    setBinding('codex', 'auto');
    const stats = failReads(t, 'stat', code, count, file => file.endsWith(id(2) + '.jsonl'));
    const [lists, waiting] = await Promise.all([burst(() => recent('codex')), codex.threadAsync()]);
    for (const list of lists) assert.deepEqual(list.map(s => s.id), [id(1)]);
    // Preserve the existing best-effort result for an already waiting reader.
    assert.equal(waiting, lists[0][0].id);
    assert.equal(stats.callCount(), count + 1);
    assert.equal(await codex.threadAsync(), id(2));
    assert.equal(stats.callCount(), count + 3);
  });
}

for (const failures of [2, 3, Infinity]) {
  test('automatic readers behind an empty failed scan share a bounded follow-up, failures=' + failures, async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    sessions(dir, 2);
    setBinding('codex', 'auto');
    const reads = failReads(t, 'readdir', 'EIO', failures);
    const [lists, ids] = await Promise.all([burst(() => recent('codex')), burst(() => codex.threadAsync())]);
    const expected = failures === Infinity ? [] : [id(2), id(1)];
    for (const list of lists) assert.deepEqual(list.map(s => s.id), expected);
    for (const sid of ids) assert.equal(sid, expected[0] ?? null);
    assert.equal(reads.callCount(), failures === 2 ? 3 : 4);
  });
}

test('wider readers behind an exhausted latest-session scan cannot cache the failed result', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  sessions(dir, 2);
  setBinding('codex', 'auto');
  const reads = failReads(t, 'readdir', 'EIO', 4);
  const [ids, lists] = await Promise.all([burst(() => codex.threadAsync()), burst(() => recent('codex', 8))]);
  for (const sid of ids) assert.equal(sid, null);
  for (const list of lists) assert.deepEqual(list, []);
  assert.equal(reads.callCount(), 4);
  for (const list of await burst(() => recent('codex', 8))) {
    assert.deepEqual(list.map(s => s.id), [id(2), id(1)]);
  }
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(reads.callCount(), 5);
});

test('one hundred automatic readers cannot each retry a persistent root failure', async t => {
  const {dir, setBinding, codex} = await fixture(t);
  sessions(dir, 2);
  setBinding('codex', 'auto');
  const reads = failReads(t, 'readdir', 'EIO', Infinity);
  const ids = await Promise.all(Array.from({length: 100}, () => codex.threadAsync()));
  for (const sid of ids) assert.equal(sid, null);
  assert.equal(reads.callCount(), 4);
});

test('mixed readers do not downgrade the depth or shorten the TTL of a healthy empty list', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  sessions(dir, 0);
  setBinding('codex', 'auto');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const reads = spy(t, 'readdir');
  const [lists, ids] = await Promise.all([burst(() => recent('codex')), burst(() => codex.threadAsync())]);
  for (const list of lists) assert.deepEqual(list, []);
  for (const sid of ids) assert.equal(sid, null);
  sessions(dir, 2);
  now += 24999;
  assert.equal(await codex.threadAsync(), null);
  assert.deepEqual(await recent('codex'), []);
  assert.equal(reads.callCount(), 1);
  now++;
  assert.deepEqual((await recent('codex')).map(s => s.id), [id(2), id(1)]);
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(reads.callCount(), 2);
});

test('an absent Codex root still caches a genuinely empty result for the existing TTL', async t => {
  const {dir, recent} = await fixture(t);
  const reads = spy(t, 'readdir');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.deepEqual(await recent('codex'), []);
  sessions(dir, 1);
  now += 24999;
  assert.deepEqual(await recent('codex'), []);
  assert.equal(reads.callCount(), 1);
  now++;
  assert.equal((await recent('codex'))[0].id, id(1));
  assert.equal(reads.callCount(), 2);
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
