import test from 'node:test';
import assert from 'node:assert/strict';
import html from '../relay/web-app.mjs';
import * as crypto from '../relay/crypto.mjs';

// Run the actual browser poll with isolated state, a synthetic relay and a controlled clock.
const source = html.slice(html.indexOf('async function pollInbox()'), html.indexOf('async function sendEncrypted('));
const makePage = new Function('state', 'document', 'C', 'api', 'saveState', 'renderFeed', 'Date', `
  const currentView = 'activity';
  ${source}
  return { poll: pollInbox, replace(next) { state = next; } };
`);
const identity = crypto.newIdentity();
const author = crypto.newDevice();
const device = crypto.newDevice();
const handle = 'fixture';
const start = 1800000000;
const sign = (id, at = start) => ({
  home_id: id,
  cert: crypto.certify(identity, {
    handle, home_id: id, agents: ['agent'], sign_key: author.sign_pub, box_key: author.box_pub,
  }, 60, at),
});
const homes = [sign('one'), sign('two')];
const message = (id, body) => ({
  id, from_home: 'one', envelope: crypto.seal(author, {handle, home: 'one', agent: 'agent'},
    {handle, agent: 'me'}, device.box_pub, body),
});
const item = message('m1', {text: 'Hello'});
const account = () => ({handle, identity, webHome: {device, home_id: 'web', home_token: 'test'}});

function page() {
  const session = account();
  const log = {paths: [], checks: [], opened: 0, acks: [], saves: 0, renders: 0};
  const relay = {now: start, roster: () => ({homes}), inbox: () => ({messages: [item]}), ack: () => ({})};
  const doc = {hidden: false};
  const C = {
    checkCert(pub, name, cert, now = relay.now) {
      log.checks.push(cert?.payload?.home_id);
      return crypto.checkCert(pub, name, cert, now);
    },
    open(...args) { log.opened++; return crypto.open(...args); },
  };
  const api = async (path, body, token) => {
    log.paths.push([path, token]);
    if (path === '/v2/identity/fixture') return relay.roster();
    if (path === '/v2/inbox') return relay.inbox();
    if (path === '/v2/ack') { log.acks.push(body.ids); return relay.ack(); }
    throw Error('Unexpected request');
  };
  return {...makePage(session, doc, C, api, () => log.saves++, () => log.renders++,
    {now: () => relay.now * 1000}), session, relay, doc, log};
}

test('hidden and signed-out pages stay idle; empty polls keep relay order without opening or checking messages', async () => {
  const p = page();
  p.doc.hidden = true;
  await p.poll();
  p.doc.hidden = false;
  p.replace(null);
  await p.poll();
  assert.deepEqual(p.log.paths, []);
  p.replace(p.session);
  p.relay.inbox = () => ({messages: []});
  await p.poll();
  assert.deepEqual(p.log, {paths: [['/v2/identity/fixture', undefined], ['/v2/inbox', 'test']],
    checks: [], opened: 0, acks: [], saves: 0, renders: 0});
});

test('each nonempty poll checks every home and handles text, tasks, reactions, receipts and replay', async () => {
  const p = page();
  const messages = [item, message('m2', {task: {id: 'task', title: 'A'}}),
    message('m3', {reaction: {for: item.id, emoji: 'ok'}}), message('m4', {receipt: {}})];
  p.relay.inbox = () => ({messages});
  p.relay.ack = () => { throw Error('Dropped acknowledgement'); };
  await p.poll();
  p.relay.ack = () => ({});
  await p.poll();
  assert.deepEqual(p.log.checks, ['one', 'two', 'one', 'two']);
  assert.equal(p.log.opened, 8);
  assert.deepEqual(p.log.acks, [messages.map(m => m.id), messages.map(m => m.id)]);
  assert.equal(p.session.messages.length, 1);
  assert.equal(p.session.messages[0].text, 'Hello');
  assert.deepEqual(p.session.messages[0].reactions, {ok: ['agent']});
  assert.equal(p.session.taskMeta.task.title, 'A');
  assert.equal(p.log.saves, 2);
  assert.equal(p.log.renders, 2);
});

test('unavailable or malformed responses do not cause an acknowledgement and the next poll recovers', async () => {
  const p = page();
  const {roster, inbox} = p.relay;
  p.relay.roster = () => { throw Error('Directory offline'); };
  await p.poll();
  p.relay.roster = () => ({homes: [null]});
  await p.poll();
  p.relay.roster = () => ({homes: [{}]});
  await p.poll();
  assert.equal(p.log.paths.length, 3);
  p.relay.roster = roster;
  p.relay.inbox = () => { throw Error('Connection dropped'); };
  await p.poll();
  p.relay.inbox = () => ({messages: 'malformed'});
  await p.poll();
  p.relay.inbox = () => ({messages: [item, {}]});
  await p.poll();
  assert.equal(p.log.opened, 0);
  assert.deepEqual(p.log.acks, []);
  p.relay.inbox = inbox;
  await p.poll();
  assert.deepEqual(p.log.acks, [['m1']]);
  assert.equal(p.log.saves, 1);
});

test('a changed identity, invalid signature or already expired cert still rejects the message', async () => {
  for (const invalid of [sign('one', start - 60), {...homes[0], cert: {...homes[0].cert, sig: 'bad'}}]) {
    const p = page();
    p.relay.roster = () => ({homes: [invalid]});
    await p.poll();
    assert.equal(p.log.opened, 0);
    assert.equal(p.log.saves, 0);
    assert.deepEqual(p.log.acks, [['m1']]);
  }
  const p = page();
  p.session.identity = crypto.newIdentity();
  await p.poll();
  assert.equal(p.log.opened, 0);
  assert.equal(p.log.saves, 0);
});

test('a sender cert changing validity during the inbox wait gets a fresh poll before any ACK', async () => {
  for (const cert of [sign('one'), sign('one', start + 120)]) {
    const p = page();
    p.relay.roster = () => ({homes: [cert]});
    p.relay.inbox = () => { p.relay.now = start + 60; return {messages: [item]}; };
    await p.poll();
    assert.equal(p.log.opened, 0);
    assert.deepEqual(p.log.acks, []);
    p.relay.roster = () => ({homes: [sign('one', p.relay.now)]});
    await p.poll();
    assert.deepEqual(p.log.acks, [['m1']]);
    assert.equal(p.session.messages[0].text, 'Hello');
  }
});

test('unrelated certificate expiry does not block a valid sender', async () => {
  const p = page();
  p.relay.roster = () => ({homes: [sign('one', start + 10), sign('two')]});
  p.relay.inbox = () => { p.relay.now = start + 60; return {messages: [item]}; };
  await p.poll();
  assert.deepEqual(p.log.checks, ['one', 'two']);
  assert.deepEqual(p.log.acks, [['m1']]);
  assert.equal(p.session.messages[0].text, 'Hello');
});

test('account and web home replacement never carry work across a response boundary', async () => {
  for (const step of ['roster', 'inbox', 'ack']) {
    for (const replace of ['account', 'home', 'logout']) {
      const p = page();
      const next = account();
      next.webHome.home_token = 'other';
      const reply = p.relay[step];
      p.relay[step] = () => {
        if (replace === 'home') p.session.webHome = next.webHome;
        else p.replace(replace === 'account' ? next : null);
        return reply();
      };
      await p.poll();
      assert.equal(p.log.paths.length, {roster: 1, inbox: 2, ack: 3}[step], step + ' ' + replace);
      assert.equal(p.log.saves, 0);
      assert.equal(p.log.renders, 0);
      assert.equal(next.messages, undefined);
    }
  }
});

test('overlapping polls use their own rosters and an empty reply cannot suppress a message', async () => {
  const p = page();
  const slow = Promise.withResolvers();
  const arrived = Promise.withResolvers();
  p.relay.inbox = () => { arrived.resolve(); return slow.promise; };
  const first = p.poll();
  await arrived.promise;
  p.relay.roster = () => ({homes: []});
  p.relay.inbox = () => ({messages: []});
  await p.poll();
  slow.resolve({messages: [item]});
  await first;
  assert.deepEqual(p.log.acks, [['m1']]);
  assert.equal(p.session.messages[0].text, 'Hello');
  assert.equal(p.log.saves, 1);
});
