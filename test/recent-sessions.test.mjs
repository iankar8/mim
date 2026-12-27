import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const id = i => '11111111-abcd-4000-8000-' + String(i).padStart(12, '0');
const burst = fn => Promise.all(Array.from({length: 20}, (_, i) => fn(i)));

async function fixture(t, agent = 'codex') {
  const dir = mkdtempSync(join(tmpdir(), 'mim-recent-'));
  const old = {HOME: process.env.HOME, AIM_HOME_DIR: process.env.AIM_HOME_DIR, AIM_AGENTS: process.env.AIM_AGENTS};
  process.env.HOME = dir;
  process.env.AIM_AGENTS = agent;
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
  return {dir, recent, setBinding, codex: adapters.codex, adapters};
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
  ['readdir', 'ETIMEDOUT'], ['stat', 'ETIMEDOUT'], ['open', 'ETIMEDOUT'],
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

for (const [code, count] of [['EIO', 2], ['ETIMEDOUT', 2], ['EACCES', 1], ['EPERM', 1]]) {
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

test('a first-pass root timeout cannot cache an empty result or multiply retries by reader', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  sessions(dir, 2);
  setBinding('codex', 'auto');
  const reads = failReads(t, 'readdir', 'ETIMEDOUT', 2);
  const [lists, ids] = await Promise.all([burst(() => recent('codex')), burst(() => codex.threadAsync())]);
  for (const list of lists) assert.deepEqual(list, []);
  for (const sid of ids) assert.equal(sid, null);
  assert.equal(reads.callCount(), 2);
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(reads.callCount(), 3);
});

for (const agent of ['codex', 'claude']) {
  for (const method of agent === 'codex' ? ['readdir'] : ['readdir', 'stat']) {
    for (const immediate of [true, false]) {
      test(agent + ' retries a listed directory at ' + method + ', immediate return=' + immediate, async t => {
        const {dir, recent, setBinding, codex} = await fixture(t, agent);
        const root = agent === 'codex' ? sessions(dir, 2) : join(dir, '.claude/projects');
        const target = join(root, 'new'), parked = join(dir, 'parked');
        if (agent === 'codex') {
          mkdirSync(target);
          renameSync(join(root, 'rollout-' + id(2) + '.jsonl'), join(target, id(2) + '.jsonl'));
        } else {
          otherSession(dir, agent, 1);
          otherSession(dir, agent, 2, 'new');
        }
        setBinding(agent, 'auto');
        let now = Date.now(), attempts = 0;
        t.mock.method(Date, 'now', () => now);
        const read = fs[method];
        spy(t, method, async (path, ...args) => {
          if (path !== target || ++attempts !== 1) return read(path, ...args);
          renameSync(target, parked);
          try { return await read(path, ...args); }
          finally { if (immediate) renameSync(parked, target); }
        });
        for (const page of await burst(() => recent(agent))) {
          assert.deepEqual(page.map(s => s.id), immediate ? [id(2), id(1)] : [id(1)]);
        }
        assert.equal(attempts, 2);
        if (!immediate) renameSync(parked, target);
        now += 24999;
        const latest = () => agent === 'codex' ? codex.threadAsync() : recent(agent, 1).then(rows => rows[0]?.id);
        assert.equal(await latest(), id(2));
        assert.equal(await latest(), id(2));
        assert.equal(attempts, immediate ? 2 : 3);
      });
    }
  }

  for (const mode of ['vanish', 'replace', 'older on open', 'older after timeout']) {
    test(agent + ' refreshes metadata for a disappearing listed session: ' + mode, async t => {
      const {dir, recent, setBinding, codex} = await fixture(t, agent);
      if (agent === 'codex') sessions(dir, 2);
      else for (const i of [1, 2]) otherSession(dir, agent, i);
      setBinding(agent, 'auto');
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const file = agent === 'codex' ? join(dir, '.codex/sessions/rollout-' + id(2) + '.jsonl')
        : join(dir, '.claude/projects/demo', id(2) + '.jsonl');
      const restore = time => { writeFileSync(file, ''); utimesSync(file, time, time); };
      const method = mode.startsWith('older') ? 'open' : 'stat';
      const read = fs[method];
      let attempts = 0;
      spy(t, method, async (path, ...args) => {
        if (path !== file || ++attempts !== 1) return read(path, ...args);
        rmSync(file);
        try {
          if (mode === 'older after timeout') throw Object.assign(new Error('timeout'), {code: 'ETIMEDOUT'});
          return await read(path, ...args);
        }
        finally { if (mode !== 'vanish') restore(method === 'open' ? 999 : 1002); }
      });
      const dirs = spy(t, 'readdir');
      const cold = await burst(() => recent(agent));
      if (method === 'stat') {
        for (const list of cold) assert.deepEqual(list.map(s => s.id), mode === 'vanish' ? [id(1)] : [id(2), id(1)]);
        assert.equal(attempts, 2);
      }
      const initial = dirs.callCount();
      if (mode === 'vanish') restore(1002);
      now += 24999;
      const latest = () => agent === 'codex' ? codex.threadAsync() : recent(agent, 1).then(rows => rows[0]?.id);
      const expected = method === 'open' ? id(1) : id(2);
      assert.equal(await latest(), expected);
      assert.equal(await latest(), expected);
      assert.equal(dirs.callCount(), mode === 'replace' ? initial : 2 * initial);
    });
  }

  for (const dropAt of [1, 2]) {
    test(agent + ' skips a session removed before head read ' + dropAt + ' and rechecks after restoration', async t => {
      const {dir, recent} = await fixture(t, agent);
      if (agent === 'codex') {
        sessions(dir, 2);
        if (dropAt === 2) writeFileSync(join(dir, '.codex/session_index.jsonl'), '');
      } else {
        for (const i of [1, 2]) otherSession(dir, agent, i);
      }
      const file = agent === 'codex' ? join(dir, '.codex/sessions/rollout-' + id(2) + '.jsonl')
        : join(dir, '.claude/projects/demo', id(2) + '.jsonl');
      writeFileSync(file, '');
      const open = fs.open;
      let attempts = 0;
      spy(t, 'open', async (path, ...args) => {
        if (path === file && ++attempts === dropAt) rmSync(file);
        return open(path, ...args);
      });
      for (const list of await burst(() => recent(agent))) assert.deepEqual(list.map(s => s.id), [id(1)]);
      assert.equal(attempts, dropAt + 1);
      writeFileSync(file, '');
      assert.equal((await recent(agent, 1))[0].id, id(2));
      const restored = attempts;
      assert.equal((await recent(agent, 1))[0].id, id(2));
      assert.equal(attempts, restored);
    });
  }
}

test('a burst shares one retry across all missing session files', async t => {
  const {dir, recent} = await fixture(t);
  sessions(dir, 8);
  const stats = failReads(t, 'stat', 'ENOENT', 9);
  for (const page of await burst(() => recent('codex'))) assert.deepEqual(page, []);
  assert.equal(stats.callCount(), 9);
  for (const page of await burst(() => recent('codex'))) assert.equal(page[0].id, id(8));
  assert.equal(stats.callCount(), 17);
});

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
  const metadata = spy(t, 'lstat');
  const old = recent('codex');
  await ready;
  const waiting = recent('codex');
  setBinding('codex', id(2));
  const fresh = recent('codex');
  try {
    // The new scan must start immediately and finish before releasing the old one.
    assert.equal(metadata.callCount(), 2);
    assert.equal((await fresh)[0].id, id(2));
    assert.equal(reads.callCount(), 2);
  } finally {
    release();
    await Promise.all([old, waiting, fresh]);
  }
  assert.deepEqual(await old, await fresh);
  assert.deepEqual(await waiting, await fresh);
  assert.deepEqual(await recent('codex'), await fresh);
  assert.equal(dirs.callCount(), 2);
});

function onSnapshot(t, folder, act) {
  const read = fs.readdir;
  let snapshots = 0;
  return spy(t, 'readdir', async (...args) => {
    const entries = await read(...args);
    if (args[0] === folder) act(++snapshots);
    return entries;
  });
}

for (const start of [0, 1]) {
  test('a new external session reaches readers arriving after the directory snapshot, start=' + start, async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    const root = sessions(dir, start);
    setBinding('codex', 'auto');
    let lists, latest;
    const reads = spy(t, 'readFile');
    const dirs = onSnapshot(t, root, pass => {
      if (pass !== 1) return;
      sessions(dir, start + 1);
      lists = burst(() => recent('codex'));
      latest = burst(() => codex.threadAsync());
    });
    await recent('codex');
    const expected = start ? [id(2), id(1)] : [id(1)];
    for (const row of await lists) assert.deepEqual(row.map(s => s.id), expected);
    for (const sid of await latest) assert.equal(sid, expected[0]);
    assert.equal(await codex.threadAsync(), expected[0]);
    assert.deepEqual((await recent('codex')).map(s => s.id), expected);
    assert.equal(dirs.callCount(), 2);
    assert.equal(reads.callCount(), 2);
  });
}

test('a new day directory reaches a late automatic reader without a matching index entry', async t => {
  const {dir, setBinding, codex} = await fixture(t);
  const root = sessions(dir, 1);
  setBinding('codex', 'auto');
  const month = join(root, '2026', '12');
  mkdirSync(join(month, '25'), {recursive: true});
  const reads = spy(t, 'readFile');
  let latest;
  onSnapshot(t, month, pass => {
    if (pass !== 1) return;
    const day = join(month, '26');
    mkdirSync(day);
    writeFileSync(join(day, id(2) + '.jsonl'), '{"type":"session_meta","payload":{"cwd":"/test/new"}}');
    latest = codex.threadAsync();
  });
  await codex.threadAsync();
  assert.equal(await latest, id(2));
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(reads.callCount(), 1);
});

test('a later group during the recheck sees its new session and the last result stays cached', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  const root = sessions(dir, 1);
  setBinding('codex', 'auto');
  const groups = [];
  const dirs = onSnapshot(t, root, pass => {
    if (pass > 2) return;
    sessions(dir, pass + 1);
    groups.push(burst(() => codex.threadAsync()));
  });
  await recent('codex');
  for (const sid of await groups[0]) assert.equal(sid, id(2));
  for (const sid of await groups[1]) assert.equal(sid, id(3));
  assert.equal(await codex.threadAsync(), id(3));
  assert.deepEqual((await recent('codex')).map(s => s.id), [3,2,1].map(id));
  assert.equal(dirs.callCount(), 3);
});

test('a late title-only edit is visible even if the session file is unchanged', async t => {
  const {dir, recent} = await fixture(t);
  const root = sessions(dir, 1);
  let waiting;
  onSnapshot(t, root, pass => {
    if (pass !== 1) return;
    writeFileSync(join(dir, '.codex', 'session_index.jsonl'), JSON.stringify({id: id(1), thread_name: 'Revised title'}));
    waiting = recent('codex');
  });
  await recent('codex');
  assert.equal((await waiting)[0].label, 'Revised title');
  assert.equal((await recent('codex'))[0].label, 'Revised title');
});

test('an index replaced during a read cannot hide a newly titled work session', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  const root = sessions(dir, 1);
  setBinding('codex', 'auto');
  const index = join(dir, '.codex', 'session_index.jsonl');
  writeFileSync(index + '.new', JSON.stringify({id: id(2), thread_name: 'New session'}));
  const lstat = fs.lstat;
  const metadata = spy(t, 'lstat', async (...args) => {
    await new Promise(resolve => setImmediate(resolve));
    return lstat(...args);
  });
  const read = fs.readFile;
  let replaced = false;
  const reads = spy(t, 'readFile', async (...args) => {
    if (replaced) return read(...args);
    replaced = true;
    const old = readFileSync(...args);
    renameSync(index + '.new', index);
    return old;
  });
  let waiting, latest;
  onSnapshot(t, root, pass => {
    if (pass !== 1) return;
    writeFileSync(join(root, id(2) + '.jsonl'), '{"type":"session_meta","payload":{"cwd":"/test/.aim2/codex-work"}}');
    waiting = recent('codex');
    latest = codex.threadAsync();
  });
  await recent('codex');
  assert.equal((await waiting)[0].label, 'New session');
  assert.equal(await latest, id(2));
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(metadata.callCount(), 2);
  assert.equal(reads.callCount(), 2);
});

for (const [mode, changes, expected] of [
  ['pin', [id(1)], id(1)],
  ['same pin twice', [id(1), id(1)], id(1)],
  ['clear', [null], null],
  ['return to automatic', [id(1), 'auto'], id(2)],
]) {
  test('a pending automatic target respects a binding change during its scan: ' + mode, async t => {
    const {dir, codex, setBinding} = await fixture(t);
    const root = sessions(dir, 2);
    setBinding('codex', 'auto');
    let waiting;
    const dirs = onSnapshot(t, root, pass => {
      if (pass !== 1) return;
      waiting = burst(() => codex.threadAsync());
      for (const next of changes) setBinding('codex', next);
    });
    assert.equal(await codex.threadAsync(), expected);
    for (const sid of await waiting) assert.equal(sid, expected);
    assert.equal(await codex.threadAsync(), expected);
    assert.equal(dirs.callCount(), 2);
  });
}

for (const failure of [0, 2, 'always']) {
  test('a reader joining an old Codex index can find a newly titled work session, failed stamp=' + failure, async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    const root = sessions(dir, 1);
    setBinding('codex', 'auto');
    const {lstat, readFile} = fs;
    let stats = 0, waiting, latest;
    spy(t, 'lstat', async (...args) => {
      if (++stats === failure || failure === 'always') throw Object.assign(new Error('stamp'), {code: 'EIO'});
      return lstat(...args);
    });
    const reads = spy(t, 'readFile', async (...args) => {
      const text = await readFile(...args);
      if (!waiting) {
        sessions(dir, 2);
        writeFileSync(join(root, 'rollout-' + id(2) + '.jsonl'), '{"type":"session_meta","payload":{"cwd":"/test/.aim2/codex-work"}}');
        waiting = burst(() => recent('codex'));
        latest = codex.threadAsync();
      }
      return text;
    });
    await recent('codex');
    for (const rows of await waiting) assert.deepEqual(rows.map(s => s.label), ['Title 2', 'Title 1']);
    assert.equal(await latest, id(2));
    assert.equal(await codex.threadAsync(), id(2));
    assert.equal(reads.callCount(), 2);
  });
}

function otherSession(dir, agent, i, project = 'demo') {
  const claude = agent === 'claude';
  const parent = claude ? join(dir, '.claude', 'projects', project)
    : join(dir, '.gemini', 'antigravity-cli', 'brain', id(i), '.system_generated', 'logs');
  mkdirSync(parent, {recursive: true});
  const file = join(parent, claude ? id(i) + '.jsonl' : 'transcript.jsonl');
  const content = 'Session ' + i;
  writeFileSync(file, JSON.stringify(claude ? {type: 'user', message: {content}} : {type: 'USER_INPUT', content}));
  utimesSync(file, 1000 + i, 1000 + i);
}

for (const [agent, folder] of [
  ['claude', '.claude/projects'], ['claude', '.claude/projects/demo'], ['agy', '.gemini/antigravity-cli/brain'],
]) {
  test('same-turn readers share one pass and late readers share one recheck in ' + folder, async t => {
    const {dir, recent, setBinding} = await fixture(t, agent);
    otherSession(dir, agent, 1);
    let waiting, passes = 0;
    onSnapshot(t, join(dir, folder), pass => {
      passes = pass;
      if (pass !== 2) return;
      otherSession(dir, agent, 2, folder === '.claude/projects' ? 'new' : 'demo');
      waiting = burst(i => recent(agent, i % 2 ? 1 : 8));
    });
    for (const row of await burst(() => recent(agent))) assert.deepEqual(row.map(s => s.id), [id(1)]);
    assert.equal(passes, 1);
    setBinding(agent, 'auto');
    await recent(agent);
    for (const [i, row] of (await waiting).entries()) {
      assert.deepEqual(row.map(s => s.id), i % 2 ? [id(2)] : [id(2), id(1)]);
    }
    assert.equal((await recent(agent, 1))[0].id, id(2));
    assert.equal(passes, 3);
  });
}

for (const agent of ['claude', 'agy']) {
  for (const pin of [id(1), null]) {
    test(agent + ' respects a ' + (pin ? 'pin' : 'clear') + ' during automatic selection', async t => {
      const {dir, setBinding, adapters} = await fixture(t, agent);
      for (const i of [1, 2]) otherSession(dir, agent, i);
      setBinding(agent, 'auto');
      const root = agent === 'claude' ? '.claude/projects' : '.gemini/antigravity-cli/brain';
      onSnapshot(t, join(dir, root), pass => { if (pass === 1) setBinding(agent, pin); });
      const command = t.mock.method(childProcess, 'execFile', (bin, args, opts, done) => {
        done(null, '{"result":"ok","response":"ok"}', '');
        return {};
      });
      syncBuiltinESMExports();
      t.after(() => { command.mock.restore(); syncBuiltinESMExports(); });
      await adapters[agent].run({own: true, from: {handle: 'test', agent: 'me'}, text: 'fixture'});
      assert.equal(command.mock.callCount(), 1);
      const [bin, args] = command.mock.calls[0].arguments;
      assert.equal(bin, agent);
      const flag = agent === 'claude' ? '--resume' : '--conversation';
      if (pin) assert.equal(args[args.indexOf(flag) + 1], pin);
      else {
        assert.equal(args.includes(flag), false);
        if (agent === 'claude') assert.ok(args.includes('--session-id'));
      }
    });
  }
}

for (const agent of ['claude', 'agy']) {
  test(agent + ' readers joining a missing root share one check for a newly created session', async t => {
    const {dir, recent} = await fixture(t, agent);
    const read = fs.readdir;
    let waiting, roots = 0;
    spy(t, 'readdir', async (...args) => {
      if (args[1]?.withFileTypes) roots++;
      try { return await read(...args); }
      catch (e) {
        if (e.code === 'ENOENT' && !waiting) {
          otherSession(dir, agent, 1);
          waiting = burst(i => recent(agent, i % 2 ? 1 : 8));
        }
        throw e;
      }
    });
    assert.deepEqual(await recent(agent), []);
    for (const list of await waiting) assert.deepEqual(list.map(s => s.id), [id(1)]);
    assert.equal((await recent(agent))[0].id, id(1));
    assert.equal(roots, 2);
  });
}

for (const method of ['stat', 'readFile']) {
  test('late readers find a newer session despite an unrelated ' + method + ' permission error', async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    const root = sessions(dir, 1);
    setBinding('codex', 'auto');
    const old = join(root, id(0) + '.jsonl');
    if (method === 'stat') { writeFileSync(old, ''); utimesSync(old, 1000, 1000); }
    failReads(t, method, 'EACCES', 2, file => method === 'readFile' || file === old);
    let waiting, latest;
    const dirs = onSnapshot(t, root, pass => {
      if (pass !== 1) return;
      writeFileSync(join(root, id(2) + '.jsonl'), '');
      waiting = burst(() => recent('codex'));
      latest = codex.threadAsync();
    });
    assert.deepEqual((await recent('codex')).map(s => s.id), [id(1)]);
    for (const list of await waiting) assert.deepEqual(list.map(s => s.id), [id(2), id(1)]);
    assert.equal(await latest, id(2));
    assert.equal(dirs.callCount(), 2);
    // The second partial result must not persist after permissions recover.
    assert.equal((await recent('codex'))[0].id, id(2));
    assert.equal(dirs.callCount(), 3);
  });
}

test('a failed index read cannot supply titles for a late reader of the same index', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  const root = sessions(dir, 1);
  setBinding('codex', 'auto');
  writeFileSync(join(dir, '.codex', 'session_index.jsonl'), JSON.stringify({id: id(2), thread_name: 'New session'}));
  const read = fs.readFile;
  let waiting, latest;
  const reads = spy(t, 'readFile', async (...args) => {
    if (waiting) return read(...args);
    writeFileSync(join(root, id(2) + '.jsonl'), '{"type":"session_meta","payload":{"cwd":"/test/.aim2/codex-work"}}');
    waiting = recent('codex');
    latest = codex.threadAsync();
    throw Object.assign(new Error('denied'), {code: 'EACCES'});
  });
  assert.deepEqual((await recent('codex')).map(s => s.id), [id(1)]);
  assert.equal((await waiting)[0].label, 'New session');
  assert.equal(await latest, id(2));
  assert.equal(await codex.threadAsync(), id(2));
  assert.equal(reads.callCount(), 2);
});

test('a late automatic reader cannot retry a failed recheck of a denied root', async t => {
  const {dir, recent, setBinding, codex} = await fixture(t);
  sessions(dir, 1);
  setBinding('codex', 'auto');
  let waiting;
  const dirs = spy(t, 'readdir', async () => {
    waiting ??= burst(() => codex.threadAsync());
    throw Object.assign(new Error('denied'), {code: 'EACCES'});
  });
  assert.deepEqual(await recent('codex'), []);
  for (const sid of await waiting) assert.equal(sid, null);
  assert.equal(dirs.callCount(), 2);
});

for (const [code, failures] of [
  ['EACCES', 1], ['ETIMEDOUT', 1], ['ENOENT', 1], ['ETIMEDOUT', 2], ['deleted', 0],
]) {
  test('a late stat failure cannot cache an older target: ' + code + ' x' + failures, async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    const root = sessions(dir, 2);
    const newest = join(root, 'rollout-' + id(2) + '.jsonl');
    const old = join(root, id(0) + '.jsonl');
    writeFileSync(old, '');
    utimesSync(old, 1000, 1000);
    setBinding('codex', 'auto');
    let pass, waiting, attempts = 0;
    const stat = fs.stat;
    spy(t, 'stat', async (file, ...args) => {
      if (pass === 1 && code === 'EACCES' && file === old) throw Object.assign(new Error('old denied'), {code});
      if (pass === 2 && file === newest && ++attempts <= failures) throw Object.assign(new Error('newest'), {code});
      return stat(file, ...args);
    });
    const dirs = onSnapshot(t, root, n => {
      pass = n;
      if (pass === 1) waiting = burst(() => codex.threadAsync());
      if (pass === 2 && code === 'deleted') rmSync(newest);
    });
    assert.equal((await recent('codex'))[0].id, id(2));
    const expected = code === 'deleted' ? id(1) : id(2);
    for (const sid of await waiting) assert.equal(sid, failures === 2 ? id(1) : expected);
    assert.equal(attempts, 2);
    assert.equal(dirs.callCount(), 2);
    assert.equal(await codex.threadAsync(), expected);
    assert.equal(await codex.threadAsync(), expected);
    assert.equal(dirs.callCount(), 3);
  });
}

for (const failNewest of [false, true]) {
  test('an absent Antigravity transcript keeps the directory fallback and retry, fault=' + failNewest, async t => {
    const {dir, recent} = await fixture(t, 'agy');
    const root = join(dir, '.gemini/antigravity-cli/brain');
    const log = i => join(root, id(i), '.system_generated/logs/transcript.jsonl');
    for (const i of [1, 2]) otherSession(dir, 'agy', i);
    rmSync(log(1));
    utimesSync(join(root, id(1)), 1000, 1000);
    let pass, waiting, missing = 0, attempts = 0, release;
    const checked = new Promise(resolve => { release = resolve; });
    const stat = fs.stat;
    spy(t, 'stat', async (file, ...args) => {
      if (pass === 2 && file === log(1)) {
        missing++;
        try { return await stat(file, ...args); }
        finally { setImmediate(release); }
      }
      if (pass === 2 && file === log(2)) {
        await checked;
        if (++attempts === 1 && failNewest) throw Object.assign(new Error('newest'), {code: 'ETIMEDOUT'});
      }
      return stat(file, ...args);
    });
    const dirs = onSnapshot(t, root, n => {
      pass = n;
      if (pass === 1) waiting = burst(() => recent('agy', 1));
    });
    assert.deepEqual((await recent('agy')).map(s => s.id), [id(2), id(1)]);
    for (const list of await waiting) assert.equal(list[0].id, id(2));
    assert.equal(missing, 1);
    assert.equal(attempts, failNewest ? 2 : 1);
    assert.equal((await recent('agy'))[0].id, id(2));
    assert.equal(dirs.callCount(), failNewest ? 3 : 2);
  });
}

test('a recovered stat failure leaves the next group its own retry', async t => {
  const {dir, recent} = await fixture(t);
  const root = sessions(dir, 2);
  let pass, attempts;
  const groups = [];
  const stat = fs.stat;
  spy(t, 'stat', async (file, ...args) => {
    if (pass > 1 && file.endsWith(id(2) + '.jsonl') && ++attempts === 1) {
      throw Object.assign(new Error('newest'), {code: 'ETIMEDOUT'});
    }
    return stat(file, ...args);
  });
  const dirs = onSnapshot(t, root, n => {
    pass = n;
    attempts = 0;
    if (pass < 4) groups.push(burst(() => recent('codex', 1)));
  });
  await recent('codex');
  for (const group of groups) for (const list of await group) assert.equal(list[0].id, id(2));
  assert.equal(dirs.callCount(), 4);
  assert.equal(attempts, 2);
});

for (const [agent, where, code, failures] of [
  ['codex', 'folder', 'ENOENT', 1], ['codex', 'folder', 'ETIMEDOUT', 1],
  ['codex', 'root', 'ETIMEDOUT', 1], ['claude', 'folder', 'EACCES', 1],
  ['claude', 'root', 'ENOENT', 1], ['agy', 'root', 'ETIMEDOUT', 1],
  ['codex', 'root', 'ETIMEDOUT', 2], ['codex', 'solo', 'ETIMEDOUT', 2],
  ['codex', 'folder', 'deleted', 0], ['claude', 'folder', 'deleted', 0], ['agy', 'root', 'deleted', 0],
]) {
  test(agent + ' late directory read in ' + where + ', ' + code + ' x' + failures, async t => {
    const {dir, recent} = await fixture(t, agent);
    const root = join(dir, {codex: '.codex/sessions', claude: '.claude/projects', agy: '.gemini/antigravity-cli/brain'}[agent]);
    function seed() {
      if (agent === 'codex') sessions(dir, 2);
      for (const i of [1, 2]) {
        const folder = i === 2 ? 'new' : 'old';
        if (agent === 'codex') {
          if (where === 'solo' && i === 1) {
            rmSync(join(root, 'rollout-' + id(i) + '.jsonl'));
            continue;
          }
          mkdirSync(join(root, folder), {recursive: true});
          renameSync(join(root, 'rollout-' + id(i) + '.jsonl'), join(root, folder, id(i) + '.jsonl'));
        } else otherSession(dir, agent, i, folder);
      }
    }
    seed();
    const target = where === 'root' ? root : join(root, 'new');
    const read = fs.readdir;
    let roots = 0, attempts = 0, waiting, active = true;
    spy(t, 'readdir', async (folder, ...args) => {
      if (folder === root) roots++;
      if (active && roots >= 2 && folder === target) {
        attempts++;
        if (code === 'deleted' && attempts === 1) rmSync(target, {recursive: true});
        if (attempts <= failures) throw Object.assign(new Error(code), {code});
      }
      const entries = await read(folder, ...args);
      if (folder === root && roots === 1) waiting = burst(i => recent(agent, i % 2 ? 8 : 1));
      return entries;
    });
    assert.deepEqual((await recent(agent)).map(s => s.id), where === 'solo' ? [id(2)] : [id(2), id(1)]);
    const expected = failures === 1 ? id(2) : where === 'folder' ? id(1) : undefined;
    for (const list of await waiting) assert.equal(list[0]?.id, expected);
    assert.equal(attempts, 2);
    active = false;
    if (code === 'deleted') seed();
    assert.equal((await recent(agent))[0].id, id(2));
    assert.equal(roots, where === 'root' ? 4 : 3);
  });
}

test('a new reader during a missing directory recheck can see the restored root', async t => {
  const {dir, recent} = await fixture(t, 'agy');
  const read = fs.readdir;
  let first, second;
  const dirs = spy(t, 'readdir', async (...args) => {
    try { return await read(...args); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (!first) first = recent('agy', 1);
      else if (!second) {
        otherSession(dir, 'agy', 2);
        second = recent('agy', 1);
      }
      throw e;
    }
  });
  assert.deepEqual(await recent('agy'), []);
  assert.deepEqual(await first, []);
  assert.equal((await second)[0].id, id(2));
  assert.equal((await recent('agy'))[0].id, id(2));
  assert.equal(dirs.callCount(), 3);
});

for (const [order, code] of [
  ['wide first', 'ENOENT'], ['latest first', 'ETIMEDOUT'], ['wide only', 'ETIMEDOUT'],
  ['during wide', null], ['after cached latest', 'ENOENT'],
]) {
  test('a wider follow-up sees a new session, ' + order, async t => {
    const {dir, recent, setBinding, codex} = await fixture(t);
    const root = sessions(dir, 1);
    const day = join(root, 'new');
    setBinding('codex', 'auto');
    let now = Date.now(), roots = 0, failed = false, wide, latest;
    t.mock.method(Date, 'now', () => now);
    const read = fs.readdir;
    spy(t, 'readdir', async (folder, ...args) => {
      // In reverse order the latest reader takes its own snapshot before the wider list.
      const widePass = order === 'latest first' ? 3 : 2;
      if (folder === day && roots === widePass && code && !failed) {
        failed = true;
        throw Object.assign(new Error(code), {code});
      }
      const entries = await read(folder, ...args);
      if (folder === root && ++roots === 1) {
        mkdirSync(day);
        writeFileSync(join(day, id(2) + '.jsonl'), '');
        if (order === 'latest first') latest = codex.threadAsync();
        if (order !== 'after cached latest') wide = recent('codex');
        if (order === 'wide first') latest = codex.threadAsync();
      } else if (folder === root && roots === 2 && order === 'during wide') {
        latest = codex.threadAsync();
      }
      return entries;
    });
    assert.equal(await codex.threadAsync(), id(1));
    if (order === 'after cached latest') wide = recent('codex');
    assert.deepEqual((await wide).map(s => s.id), [id(2), id(1)]);
    if (order !== 'wide only' && order !== 'after cached latest') assert.equal(await latest, id(2));
    assert.equal(failed, !!code);
    now += 24999;
    assert.equal(await codex.threadAsync(), id(2));
    now++;
    assert.equal(await codex.threadAsync(), id(2));
  });
}
