import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

// Exercise the daemon's readiness check without starting a home or contacting a relay.
const source = readFileSync(new URL('../home/daemon.mjs', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('let phone;'), source.indexOf('function titleOf('));

test('wait stops at the first matching name and checks the queues afresh on every call', () => {
  const reads = [];
  const queues = {inbox:['note.json.tmp', 'note.JSON'], replies:[], tasks:['task.json']};
  const pending = runInNewContext(helpers + '\npending', {
    P: file => file,
    readdirSync(dir) {
      reads.push(dir);
      const names = queues[dir.split('/').pop()];
      if (names instanceof Error) throw names;
      return names;
    }
  });
  function check(ready, ...dirs) {
    assert.equal(!!pending('bench'), ready);
    assert.deepEqual(reads.splice(0), dirs.map(dir => 'queue/bench/' + dir));
  }

  check(true, 'inbox', 'replies', 'tasks');
  queues.tasks = [];
  check(false, 'inbox', 'replies', 'tasks');
  queues.replies = ['.json'];
  check(true, 'inbox', 'replies');
  queues.inbox.push('new.json');
  let readPastMatch = false;
  Object.defineProperty(queues.inbox, 3, {get() { readPastMatch = true; return 'later.json'; }});
  check(true, 'inbox');
  assert.equal(readPastMatch, false);
  queues.inbox = Object.assign(new Error(), {code:'EACCES'});
  check(true, 'inbox', 'replies');
  queues.replies = Object.assign(new Error(), {code:'EIO'});
  check(false, 'inbox', 'replies', 'tasks');
  queues.tasks.push('next.json');
  check(true, 'inbox', 'replies', 'tasks');
});
