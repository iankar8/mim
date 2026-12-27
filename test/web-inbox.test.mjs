import test from 'node:test';
import assert from 'node:assert/strict';
import html from '../relay/web-app.mjs';
import * as crypto from '../relay/crypto.mjs';

// Run the actual browser poll with isolated state, a synthetic relay and a controlled clock.
const source = html.slice(html.indexOf('async function pollInbox()'), html.indexOf('async function sendEncrypted('));
const persistence = html.slice(html.indexOf('function loadState()'), html.indexOf('function toast('));
const makePage = new Function('localStorage', 'document', 'C', 'api', 'render', 'Date', 'toast', `
  const currentView = 'activity';
  const STORAGE_KEY = 'aim_web_account_v1';
  let savedState;
  ${persistence}
  let state = loadState();
  const renderFeed = () => render(state);
  ${source}
  return { session: state, poll: pollInbox, replace(next) { state = next; } };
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

function page(session = account()) {
  const log = {paths: [], checks: [], opened: 0, acks: [], saves: 0, renders: 0};
  const events = [], notices = [];
  const storage = {
    value: JSON.stringify(session), reads: 0,
    getItem() { this.reads++; return this.value; },
    setItem(key, value) {
      if (this.fail) throw Error('Quota exceeded');
      events.push('save ' + JSON.parse(value).webHome.home_token);
      this.value = value;
      log.saves++;
    },
  };
  const render = state => { events.push('render ' + state?.webHome?.home_token); log.renders++; };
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
    if (path === '/v2/ack') { events.push('ack ' + token); log.acks.push(body.ids); return relay.ack(); }
    throw Error('Unexpected request');
  };
  return {...makePage(storage, doc, C, api, render, {now: () => relay.now * 1000},
    msg => notices.push(msg)), storage, relay, doc, log, events, notices};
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
  assert.equal(p.storage.reads, 1, 'only the initial load');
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
  assert.equal(p.log.saves, 1);
  assert.equal(p.log.renders, 1);
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test', 'ack test']);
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
      let beforeReplacement;
      p.relay[step] = () => {
        beforeReplacement = p.events.slice();
        if (replace === 'home') p.session.webHome = next.webHome;
        else p.replace(replace === 'account' ? next : null);
        return reply();
      };
      await p.poll();
      assert.equal(p.log.paths.length, {roster: 1, inbox: 2, ack: 3}[step], step + ' ' + replace);
      assert.deepEqual(beforeReplacement, step === 'ack' ? ['save test', 'render test', 'ack test'] : []);
      assert.deepEqual(p.events, beforeReplacement, 'no effects after replacement');
      assert.equal(p.log.saves, step === 'ack' ? 1 : 0);
      assert.equal(p.log.renders, step === 'ack' ? 1 : 0);
      assert.equal(JSON.parse(p.storage.value).webHome.home_token, 'test');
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

test('an outstanding ACK already has one saved and rendered copy, even across reopen and replay', async () => {
  const p = page();
  const started = Promise.withResolvers(), held = Promise.withResolvers();
  p.relay.ack = () => { started.resolve(); return held.promise; };
  const first = p.poll();
  await started.promise;
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
  const reopened = page(JSON.parse(p.storage.value));
  assert.deepEqual(reopened.session.messages.map(m => m.id), ['m1']);
  await reopened.poll();
  assert.deepEqual(reopened.events, ['ack test']);
  p.relay.ack = () => ({});
  await p.poll();
  held.resolve({});
  await first;
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test', 'ack test']);
  assert.equal(p.session.messages.length, 1);
});

test('failed saves leave the entire batch pending without leaking nested mutations', async () => {
  const p = page({...account(), messages: [{id: 'old', reactions: {ok: ['other']}}],
    taskMeta: {task: {title: 'Old', text: ''}}});
  const before = p.storage.value;
  const messages = [item, message('m2', {reaction: {for: 'old', emoji: 'ok'}}),
    message('m3', {task: {id: 'task', title: 'New'}}), message('m4', {receipt: {}})];
  p.relay.inbox = () => ({messages});
  p.storage.fail = true;
  await p.poll();
  await p.poll();
  assert.deepEqual(p.events, []);
  assert.equal(p.notices.length, 2);
  assert.match(p.notices[0], /retry/i);
  assert.equal(p.storage.value, before);
  assert.deepEqual(p.session, JSON.parse(before));
  p.storage.fail = false;
  await p.poll();
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
  assert.deepEqual(p.log.acks, [messages.map(m => m.id)]);
  assert.deepEqual(p.session, JSON.parse(p.storage.value));
  assert.deepEqual(p.session.messages.map(m => m.id), ['old', 'm1']);
  assert.deepEqual(p.session.messages[0].reactions.ok, ['other', 'agent']);
  assert.equal(p.session.taskMeta.task.title, 'New');
});

test('a cleared, replaced or newer stored account cannot be overwritten by a stale tab', async () => {
  for (const other of [null, {...account(), handle: 'other'}, {...account(), messages: [{id: 'newer'}]}]) {
    const p = page();
    const snapshot = other && JSON.stringify(other);
    p.relay.inbox = () => { p.storage.value = snapshot; return {messages: [item]}; };
    await p.poll();
    assert.deepEqual(p.events, []);
    assert.equal(p.storage.value, snapshot);
    assert.equal(p.session.messages, undefined);
    assert.match(p.notices[0], /reload/i);
  }
});

test('a delayed task snapshot cannot undo a newer title or repeat the effects on replay', async () => {
  const p = page();
  const old = message('old', {task: {id: 'task', title: 'Old'}});
  const latest = message('new', {task: {id: 'task', title: 'New'}});
  const arrived = Promise.withResolvers(), held = Promise.withResolvers();
  p.relay.inbox = () => { arrived.resolve(); return held.promise; };
  const first = p.poll();
  await arrived.promise;
  p.relay.inbox = () => ({messages: [old, latest]});
  await p.poll();
  held.resolve({messages: [old]});
  await first;
  await p.poll();
  assert.equal(p.session.taskMeta.task.title, 'New');
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test', 'ack test']);
  assert.deepEqual(p.log.acks, [['old', 'new'], ['old', 'new']]);
});

async function holdInbox(p, messages) {
  const arrived = Promise.withResolvers(), held = Promise.withResolvers();
  p.relay.inbox = () => { arrived.resolve(); return held.promise; };
  const pending = p.poll();
  await arrived.promise;
  return () => { held.resolve({messages}); return pending; };
}

// A fresh read only returns envelopes the relay has not already acknowledged.
async function deliverPending(p, rows) {
  const acked = new Set(p.log.acks.flat());
  const messages = rows.filter(m => !acked.has(m.id));
  p.relay.inbox = () => ({messages});
  await p.poll();
  return messages.map(m => m.id);
}

test('a newer no-op page supersedes an older title even after the relay is empty', async () => {
  const p = page({...account(), taskMeta: {task: {title: 'New', text: ''}}});
  const old = message('old', {task: {id: 'task', title: 'Old'}});
  const latest = message('new', {task: {id: 'task', title: 'New'}});
  const release = await holdInbox(p, [old]);
  await deliverPending(p, [old, latest]);
  await release();
  assert.deepEqual(await deliverPending(p, [old, latest]), []);
  assert.deepEqual(p.events, ['ack test']);
  assert.deepEqual(p.log.acks, [['old', 'new']]);
  assert.equal(JSON.parse(p.storage.value).taskMeta.task.title, 'New');
  assert.equal(p.session.taskMeta.task.title, 'New');
});

test('a late row cannot return after eviction and displace the second oldest message', async () => {
  const p = page();
  const full = Array.from({length: 100}, (_, i) => ({...item, id: 'm' + (i + 1)}));
  const recent = message('m101', {text: 'Latest'});
  const release = await holdInbox(p, [item]);
  await deliverPending(p, full);
  await deliverPending(p, [recent]);
  await release();
  assert.deepEqual(await deliverPending(p, [...full, recent]), []);
  assert.deepEqual(p.log.acks, [full.map(m => m.id), ['m101']]);
  assert.equal(p.log.saves, 2);
  assert.equal(p.log.renders, 2);
  assert.deepEqual(p.session.messages.map(m => m.id), [...full.slice(1), recent].map(m => m.id));
  assert.deepEqual(JSON.parse(p.storage.value).messages, p.session.messages);
});

test('a later poll still applies its newer title when the older request finishes first', async () => {
  const p = page();
  const old = message('old', {task: {id: 'task', title: 'Old'}});
  const latest = message('new', {task: {id: 'task', title: 'New'}});
  const first = await holdInbox(p, [old]);
  const second = await holdInbox(p, [old, latest]);
  await first();
  assert.equal(p.session.taskMeta.task.title, 'Old');
  await second();
  assert.equal(p.session.taskMeta.task.title, 'New');
  assert.deepEqual(p.log.acks, [['old'], ['old', 'new']]);
  assert.deepEqual(await deliverPending(p, [old, latest]), []);
});

test('distinct superseded work stays pending until redelivery', async () => {
  const p = page();
  const release = await holdInbox(p, [item]);
  const other = message('other', {text: 'Second'});
  await deliverPending(p, [other]);
  await release();
  assert.deepEqual(p.log.acks, [['other']]);
  assert.deepEqual(await deliverPending(p, [item, other]), ['m1']);
  assert.deepEqual(p.session.messages.map(m => m.id), ['other', 'm1']);
  assert.deepEqual(p.log.acks, [['other'], ['m1']]);
});

test('an unsuccessful newer poll does not suppress a valid older response', async () => {
  const other = message('other', {text: 'Retry me'});
  for (const mode of ['offline', 'malformed', 'unverified', 'quota']) {
    const p = page();
    const release = await holdInbox(p, [item]);
    p.relay.inbox = () => {
      if (mode === 'offline') throw Error('Offline');
      if (mode === 'malformed') return {messages: [{}]};
      return {messages: [mode === 'unverified' ? {...other, from_home: 'absent'} : other]};
    };
    p.storage.fail = mode === 'quota';
    await p.poll();
    p.storage.fail = false;
    await release();
    assert.deepEqual(p.log.acks, mode === 'unverified' ? [['other'], ['m1']] : [['m1']], mode);
    assert.deepEqual(p.session.messages.map(m => m.id), ['m1'], mode);
    if (mode === 'quota') {
      assert.deepEqual(await deliverPending(p, [item, other]), ['other']);
      assert.deepEqual(p.log.acks, [['m1'], ['other']]);
      assert.deepEqual(JSON.parse(p.storage.value).messages.map(m => m.id), ['m1', 'other']);
      assert.deepEqual(p.session, JSON.parse(p.storage.value));
    }
  }
});

test('a later poll can have an older snapshot whether directory or inbox requests arrive out of order', async () => {
  const old = message('old', {task: {id: 'task', title: 'Old'}});
  const latest = message('new', {task: {id: 'task', title: 'New'}});
  for (const step of ['roster', 'inbox']) {
    for (const alreadyNew of [false, true]) {
      const seed = account();
      if (alreadyNew) seed.taskMeta = {task: {title: 'New', text: ''}};
      const p = page(seed);
      const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
      const original = p.relay[step];
      p.relay[step] = () => { p.relay[step] = original; waiting.resolve(); return resume.promise; };
      const first = p.poll();
      await waiting.promise;
      const releaseOld = await holdInbox(p, [old]);
      const fresh = {messages: [old, latest]};
      p.relay.inbox = () => fresh;
      resume.resolve(step === 'roster' ? {homes} : fresh);
      await first;
      assert.deepEqual(p.log.acks, [['old', 'new']]);
      await releaseOld();
      assert.deepEqual(await deliverPending(p, fresh.messages), []);
      assert.deepEqual(p.events, alreadyNew ? ['ack test'] : ['save test', 'render test', 'ack test']);
      assert.deepEqual(p.log.acks, [['old', 'new']]);
      assert.equal(JSON.parse(p.storage.value).taskMeta.task.title, 'New');
      assert.equal(p.session.taskMeta.task.title, 'New');
    }
  }
});

test('an overlapping partial page leaves distinct work for a fresh delivery', async () => {
  const p = page();
  const old = message('old', {task: {id: 'task', title: 'Old'}});
  const latest = message('new', {task: {id: 'task', title: 'New'}});
  const first = await holdInbox(p, [old, latest]);
  const stale = await holdInbox(p, [old, item]);
  await first();
  await stale();
  assert.deepEqual(p.log.acks, [['old', 'new']]);
  assert.deepEqual(await deliverPending(p, [old, latest, item]), ['m1']);
  assert.deepEqual(p.log.acks, [['old', 'new'], ['m1']]);
  assert.equal(p.session.taskMeta.task.title, 'New');
  assert.deepEqual(p.session.messages.map(m => m.id), ['m1']);
  assert.deepEqual(p.session, JSON.parse(p.storage.value));
});
