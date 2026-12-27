import assert from 'node:assert/strict';
import test from 'node:test';
import { open, phoneChannel } from '../home/phone.mjs';

function fixture(t, ids, held, onPut) {
  const cfg = {
    chan: 'fixture', k: Buffer.alloc(32, 1).toString('base64url'), cred: {}, after: 0,
    pushed: Object.fromEntries(ids.map(id => [id, 1])),
    nonces: Object.fromEntries(ids.map(id => [id, 'nonce-' + id])),
  };
  const puts = [], errors = [], writes = [];
  const channel = phoneChannel({
    relay: 'https://fixture.invalid', held, every: 60000,
    store: { get: () => cfg, set: value => writes.push(structuredClone(value)) },
    log: event => errors.push(event),
    getHome: () => ({ async api(path, body) {
      if (path === '/v2/chan/get?chan=fixture&after=0') return { msgs: [] };
      assert.equal(path, '/v2/chan/put?chan=fixture');
      const event = await open(cfg.k, body.blob);
      puts.push([event.type, event.id]);
      onPut?.(event);
    } }),
  });
  t.after(() => channel.stop());
  return { channel, puts, errors, writes };
}

test('an unchanged approval list does not rescan every ID for each push', async t => {
  const ids = Array.from({ length: 512 }, (_, i) => 'held-' + i);
  let reads = 0;
  const items = ids.map(id => ({ get id() { reads++; return id; } }));
  const f = fixture(t, ids, () => items);
  await f.channel.tick();
  assert.deepEqual([f.errors, f.writes, f.puts], [[], [], []]);
  assert.ok(reads >= ids.length && reads <= 8 * ids.length, 'ID reads: ' + reads);
});

test('item and clear replies respect mutations of the captured held list', async t => {
  const ids = Array.from({ length: 64 }, (_, i) => 'kept-' + i);
  const items = [...ids, 'removed', 'new', 'new'].map(id => ({ id }));
  let current = items;
  const pushed = [...ids, 'during-item', 'gone', 'back', 'removed', 'last'];
  const f = fixture(t, pushed, () => current, event => {
    if (event.type === 'item') items.push({ id: 'during-item' });
    if (event.id === 'gone') {
      current = [{ id: 'removed' }];
      items.splice(ids.length, 1, { id: 'back' });
    }
  });
  await f.channel.tick();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.puts, [['item', 'new'], ['cleared', 'gone'], ['cleared', 'removed'], ['cleared', 'last']]);
  assert.equal(f.writes.length, 1);
  for (const field of ['pushed', 'nonces']) {
    assert.deepEqual(Object.keys(f.writes[0][field]), [...ids, 'during-item', 'back', 'new']);
  }
});
