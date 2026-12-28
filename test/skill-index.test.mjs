import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSkillIndex } from '../home/recipes.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'mim-skill-index-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function manifest(root, folder, text) {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  writeFileSync(file, text);
  return file;
}

const list = (skillDirs, cacheTtlMs) => buildSkillIndex({ skillDirs, cacheTtlMs });
const burst = fn => Promise.all(Array.from({ length: 12 }, (_, i) => fn(i)));

test('one cold group indexes 220 symlinks, then hits the cache with an absent default root', async t => {
  const home = fixture(t);
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; });
  const root = join(home, '.agents', 'skills');
  mkdirSync(root, { recursive: true });
  manifest(home, 'source', '---\ndescription:   shared   words  \n---\n' + 'x'.repeat(400));
  const expected = Array.from({ length: 220 }, (_, i) => {
    const name = 'tool-' + String(i).padStart(3, '0');
    symlinkSync(join(home, 'source'), join(root, name), 'dir');
    return { name, oneLiner: 'shared words', description: 'shared words', excerpt: 'x'.repeat(320), path: join(root, name, 'SKILL.md') };
  });
  const reads = t.mock.method(fs, 'readFile');
  const dirs = t.mock.method(fs, 'readdir');
  for (const items of await burst(() => buildSkillIndex())) assert.deepEqual(items, expected);
  assert.deepEqual(await buildSkillIndex(), expected);
  assert.equal(reads.mock.callCount(), 220);
  assert.equal(dirs.mock.callCount(), 2);
});

test('overlapping explicit reloads stay independent and share the I/O limit across roots', async t => {
  const home = fixture(t);
  const roots = ['one', 'two'].map(n => join(home, n));
  for (const root of roots) for (let i = 0; i < 10; i++) manifest(root, String(i), root);
  let active = 0, peak = 0, reads = 0;
  for (const method of ['readFile', 'readdir']) {
    const original = fs[method];
    t.mock.method(fs, method, async (...args) => {
      if (method === 'readFile') reads++;
      peak = Math.max(peak, ++active);
      try { return await original(...args); } finally { active--; }
    });
  }
  const out = await burst(i => list([roots[i % 2]], 0));
  for (const [i, items] of out.entries()) {
    assert.equal(items.length, 10);
    for (const item of items) assert.equal(item.excerpt, roots[i % 2]);
  }
  assert.equal(reads, 120);
  assert.ok(peak <= 4, 'peak I/O was ' + peak);
});

test('ordered roots and exact paths distinguish duplicates and pipe characters', async t => {
  const home = fixture(t);
  const a = join(home, 'a'), b = join(home, 'b'), together = a + '|' + b;
  const file = (dir, text) => manifest(dir, 'test', '---\nname: same\n---\n' + text);
  file(a, 'first');
  file(b, 'second');
  file(together, 'separate');
  mkdirSync(join(a, 'no-manifest'));
  symlinkSync(join(a, 'missing'), join(a, 'broken'));
  writeFileSync(join(a, 'plain-file'), 'skip');
  assert.equal((await list([a, b]))[0].excerpt, 'first');
  assert.equal((await list([together]))[0].excerpt, 'separate');
  const other = await list([b, a]);
  assert.equal(other.length, 1);
  assert.equal(other[0].excerpt, 'second');
});

test('TTL zero always reloads, and TTL expiry starts at completion', async t => {
  const home = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const get = async ttl => (await list([home], ttl))[0]?.excerpt;
  assert.equal(await get(), undefined);
  manifest(home, 'one', 'v1');
  const read = fs.readFile;
  t.mock.method(fs, 'readFile', async (...args) => { now += 10; return read(...args); });
  assert.equal(await get(10), 'v1');
  manifest(home, 'one', 'v2');
  now += 9;
  assert.equal(await get(10), 'v1');
  now++;
  assert.equal(await get(10), 'v2');
  manifest(home, 'one', 'v3');
  assert.equal(await get(0), 'v3');
  assert.equal(await get(10), 'v3');
});

for (const [method, ttl] of [['readdir', 30000], ['readFile', 30000], ['readFile', 0]]) {
  test('a stalled ' + method + ' cannot block or overwrite a newer scan, ttl=' + ttl, async t => {
    const home = fixture(t);
    manifest(home, 'one', 'old');
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    const original = fs[method];
    let first = true;
    t.mock.method(fs, method, async (...args) => {
      const result = await original(...args);
      if (first) {
        first = false;
        started.resolve();
        await gate.promise;
      }
      return result;
    });
    const old = list([home]);
    await started.promise;
    let timer;
    try {
      manifest(home, 'one', 'new');
      manifest(home, 'two', 'added');
      const fresh = await Promise.race([list([home], ttl), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('new scan waited for the stalled scan')), 5000);
      })]);
      assert.deepEqual(fresh.map(x => x.excerpt), ['new', 'added']);
    } finally {
      clearTimeout(timer);
      gate.resolve();
      await old;
    }
    assert.deepEqual((await list([home])).map(x => x.excerpt), ['new', 'added']);
  });
}

for (const [method, code, failures] of [
  ['readdir', 'EMFILE', 1], ['readFile', 'ENFILE', 1], ['readFile', 'EIO', 1],
  ['readdir', 'ETIMEDOUT', 1], ['readdir', 'EIO', 2], ['readFile', 'EACCES', 1],
]) {
  test('bounded recovery after ' + method + ' ' + code + ' x' + failures, async t => {
    const home = fixture(t);
    const roots = [join(home, 'one'), join(home, 'two')];
    const first = manifest(roots[0], 'alpha', 'A');
    manifest(roots[1], 'beta', 'B');
    let attempts = 0;
    const original = fs[method];
    t.mock.method(fs, method, async (path, ...args) => {
      if ((path === first || path === roots[0]) && ++attempts <= failures) throw Object.assign(Error(code), { code });
      return original(path, ...args);
    });
    const cold = await burst(() => list(roots));
    const recovered = failures === 1 && code !== 'EACCES';
    for (const items of cold) assert.deepEqual(items.map(x => x.name), recovered ? ['alpha', 'beta'] : ['beta']);
    assert.equal(attempts, code === 'EACCES' ? 1 : 2);
    assert.deepEqual((await list(roots)).map(x => x.name), ['alpha', 'beta']);
  });
}

for (const method of ['readdir', 'readFile']) {
  for (const [first, second] of [
    ['EIO', 'ENOENT'], ['ETIMEDOUT', 'ENOENT'], ['ENFILE', 'ENOENT'], ['EMFILE', 'ENOTDIR'],
  ]) {
    test(method + ' does not cache a partial index after ' + first + ' then ' + second, async t => {
      const home = fixture(t);
      const roots = [join(home, 'one'), join(home, 'two')];
      const file = manifest(roots[0], 'alpha', 'A');
      manifest(roots[1], 'beta', 'B');
      let now = Date.now(), attempts = 0;
      t.mock.method(Date, 'now', () => now);
      const target = method === 'readdir' ? roots[0] : file;
      const original = fs[method];
      t.mock.method(fs, method, async (path, ...args) => {
        if (path === target && ++attempts <= 2) {
          const code = attempts === 1 ? first : second;
          throw Object.assign(Error(code), { code });
        }
        return original(path, ...args);
      });
      const names = async () => (await list(roots)).map(x => x.name);
      for (const page of await burst(names)) assert.deepEqual(page, ['beta']);
      assert.equal(attempts, 2);
      now += 29999;
      for (const page of await burst(names)) assert.deepEqual(page, ['alpha', 'beta']);
      assert.deepEqual(await names(), ['alpha', 'beta']);
      assert.equal(attempts, 3);
    });
  }
}

for (const ttl of [30000, 0]) {
  test('a stalled scan leaves room for another root, ttl=' + ttl, async t => {
    const home = fixture(t);
    const slow = join(home, 'slow'), fast = join(home, 'fast');
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    t.mock.method(fs, 'readdir', async root => Array.from({ length: root === slow ? 4 : 1 }, (_, i) => ({
      name: 'tool-' + i, isDirectory: () => true,
    })));
    t.mock.method(fs, 'readFile', async file => {
      if (file.startsWith(slow + '/')) {
        started.resolve();
        await gate.promise;
      }
      return 'skill';
    });
    const prior = list([slow]);
    await started.promise;
    let result;
    const next = list([fast], ttl).then(items => { result = items; });
    try {
      // All I/O is mocked. Give the cold group a full turn to start and finish.
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(result?.[0]?.path, join(fast, 'tool-0', 'SKILL.md'));
    } finally {
      gate.resolve();
      await next;
      assert.equal((await prior).length, 4);
    }
  });
}

test('only shared manifest misses retry, and genuinely missing paths remain cacheable', async t => {
  const home = fixture(t);
  const file = manifest(home, 'found', 'loaded');
  mkdirSync(join(home, 'missing'));
  const roots = [home, join(home, 'not-installed')];
  let found = 0, missing = 0;
  const original = fs.readFile;
  const dirs = t.mock.method(fs, 'readdir');
  t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (path === file && ++found === 1) throw Object.assign(Error('renamed'), { code: 'ENOENT' });
    if (path !== file) missing++;
    return original(path, ...args);
  });
  for (const items of await burst(() => list(roots))) assert.deepEqual(items.map(x => x.name), ['found']);
  assert.equal((await list(roots)).length, 1);
  assert.deepEqual([found, missing, dirs.mock.callCount()], [2, 2, 2]);
  await list(roots, 0);
  assert.deepEqual([found, missing, dirs.mock.callCount()], [3, 3, 4]);
});

test('an explicit reload supersedes both a held scan and an overlapping group', async t => {
  const home = fixture(t);
  manifest(home, 'tool', 'sample');
  const caller = new AsyncLocalStorage();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const get = (tag, ttl) => caller.run(tag, () => list([home], ttl).then(items => items[0].excerpt));
  t.mock.method(fs, 'readFile', async () => {
    const tag = caller.getStore();
    if (tag === 'first') started.resolve();
    if (tag !== 'reload') await release.promise;
    return tag;
  });
  const first = get('first');
  await started.promise;
  const later = burst(() => get('group'));
  try {
    assert.equal(await get('reload', 0), 'reload');
  } finally {
    release.resolve();
  }
  assert.equal(await first, 'first');
  for (const value of await later) assert.equal(value, 'group');
  assert.equal(await get('warm'), 'reload');
});

for (const deadline of [false, true]) {
  test('staggered callers start a fresh scan on ' + (deadline ? 'the fixed queue deadline' : 'a free slot'), async t => {
    const home = fixture(t);
    const caller = new AsyncLocalStorage();
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    t.after(() => { first.resolve(); second.resolve(); });
    const scans = [];
    let revision = 'old';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const advance = async ms => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    };
    const get = (tag, ttl) => caller.run(tag, () => list([home], ttl).then(rows => rows[0].excerpt));
    t.mock.method(fs, 'readdir', async () => {
      const tag = caller.getStore();
      scans.push(tag);
      return Array.from({ length: tag === 'first' ? 3 : 1 }, (_, i) => ({
        name: revision + i, isDirectory: () => true,
      }));
    });
    t.mock.method(fs, 'readFile', async file => {
      const tag = caller.getStore();
      if (tag === 'first') await first.promise;
      if (tag === 'second') await second.promise;
      return tag + ' ' + file;
    });

    const old = get('first');
    await advance(0);
    const overlap = get('second');
    await advance(4);
    assert.deepEqual(scans, ['first', 'second']);
    const group = [get('group')];
    await advance(4);
    for (let i = 0; i < 9; i++) {
      await advance(10);
      group.push(get('join'));
    }
    await advance(9);
    revision = 'new';
    let late, reload;
    if (deadline) {
      // At 100 ms the group has its own queue position. A later group
      // cannot join it, and explicit work can bypass that later group.
      await advance(1);
      late = get('late');
      await advance(4);
      reload = get('reload', 0);
    }
    second.resolve();
    await advance(0);
    const expected = deadline ? ['first', 'second', 'group', 'reload', 'late'] : ['first', 'second', 'group'];
    assert.deepEqual(scans, expected);
    const text = tag => tag + ' ' + join(home, 'new0', 'SKILL.md');
    for (const value of await Promise.all(group)) assert.equal(value, text('group'));
    if (deadline) {
      assert.equal(await late, text('late'));
      assert.equal(await reload, text('reload'));
    }
    first.resolve();
    await Promise.all([old, overlap]);
    assert.equal(await get('warm'), text(deadline ? 'reload' : 'group'));
    assert.deepEqual(scans, expected);
  });
}
