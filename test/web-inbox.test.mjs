import test from 'node:test';
import assert from 'node:assert/strict';
import html from '../relay/web-app.mjs';
import * as crypto from '../relay/crypto.mjs';

// Run the actual browser poll with isolated state, a synthetic relay and a controlled clock.
const source = html.slice(html.indexOf('async function pollInbox()'), html.indexOf('async function sendEncrypted('));
const persistence = html.slice(html.indexOf('function loadState()'), html.indexOf('function toast('));
const webHome = html.slice(html.indexOf('async function ensureWebHome()'), html.indexOf('function cloudPromptFor('));
const writers = html.slice(html.indexOf('async function sendEncrypted('), html.indexOf('function renderFeed()'));
const taskForm = html.slice(html.indexOf("$('taskForm').onsubmit"), html.indexOf("$('pairForm').onsubmit"));
const taskView = html.slice(html.indexOf('function renderTasks()'), html.indexOf('function renderAll()'));
const signOut = html.slice(html.indexOf("$('btnLogout').onclick"), html.indexOf("$('customForm').onsubmit"));
const makePage = new Function('localStorage', 'document', 'C', 'api', 'render', 'Date', 'toast', `
  const currentView = 'activity';
  const STORAGE_KEY = 'aim_web_account_v1';
  let savedState;
  ${persistence}
  let state = loadState();
  const renderFeed = () => render(state);
  let seq = 0;
  const remoteHomes = [], refreshTasks = async () => {}, randHex = () => 'fixture' + ++seq;
  ${webHome}
  ${source}
  ${writers}
  const fields = {taskForm: {}, taskTitle: {value: ''}, btnAddTask: {textContent: 'Add to-do'},
    taskAssignee: {value: 'agent', disabled: false, set innerHTML(value) { this.value = 'me'; }},
    taskCount: {}, taskList: {}, btnLogout: {}};
  const $ = id => fields[id];
  const window = {addEventListener(name, fn) { this[name] = fn; }};
  let relayTasks = [], activePanel, vmTimer;
  const renderAll = () => {}, confirm = () => true, clearInterval = () => {};
  ${taskView}
  ${signOut}
  ${taskForm}
  return { session: state, poll: pollInbox, replace(next) { state = next; },
    fields, submit: () => fields.taskForm.onsubmit({preventDefault() {}}),
    renderTasks, logout: fields.btnLogout.onclick,
    storageChanged: () => window.storage?.({key: STORAGE_KEY, newValue: localStorage.value}),
    send: (target = 'agent') => sendEncrypted(target, 'Outgoing'), task: () => createSharedTask('To do', 'agent') };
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
    removeItem() { this.value = null; },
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
    seal: crypto.seal, certify: crypto.certify,
  };
  const api = async (path, body, token) => {
    log.paths.push([path, token]);
    if (path === '/v2/identity/fixture') return relay.roster();
    if (path === '/v2/inbox') return relay.inbox();
    if (path === '/v2/ack') { events.push('ack ' + token); log.acks.push(body.ids); return relay.ack(); }
    if (path === '/v2/send') return relay.send?.(body) ?? {};
    if (path === '/v2/task/create') return relay.create?.(body) ?? {};
    if (path === '/v2/home/cert') return relay.renew?.() ?? {};
    throw Error('Unexpected request');
  };
  const tab = () => makePage(storage, doc, C, api, render, {now: () => relay.now * 1000}, msg => notices.push(msg));
  return {...tab(), tab, storage, relay, doc, log, events, notices};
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

function secondSender() {
  const second = crypto.newDevice();
  const otherHome = {home_id: 'two', cert: crypto.certify(identity, {
    handle, home_id: 'two', agents: ['other'], sign_key: second.sign_pub, box_key: second.box_pub,
  }, 60, start)};
  const other = {id: 'm2', from_home: 'two', envelope: crypto.seal(second,
    {handle, home: 'two', agent: 'other'}, {handle, agent: 'me'}, device.box_pub, {text: 'Second'})};
  return {otherHome, other};
}

test('conflicting sender directories leave overlapping batches pending for a fresh verified read', async () => {
  const {otherHome, other} = secondSender();
  for (const rows of [[item], [item, other]]) {
    for (const releaseFirst of [false, true]) {
      const p = page();
      const full = () => ({homes: [homes[0], otherHome]});
      p.relay.roster = full;
      const release = await holdInbox(p, [item]);
      p.relay.roster = () => ({homes: [otherHome]});
      await deliverPending(p, rows);
      if (releaseFirst) await release();
      assert.deepEqual(p.events, []);
      assert.equal(p.session.messages, undefined);
      assert.equal(p.log.opened, rows.length - 1, 'no opening with the old directory');
      p.relay.roster = full;
      const ids = rows.map(m => m.id);
      assert.deepEqual(await deliverPending(p, rows), ids);
      if (!releaseFirst) await release();
      assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
      assert.deepEqual(p.log.acks, [ids]);
      assert.deepEqual(JSON.parse(p.storage.value).messages.map(m => m.id), ids);
    }
  }
});

test('a stalled earlier directory cannot consume a disputed row or block a fresh poll', async () => {
  const {otherHome, other} = secondSender();
  for (const scenario of ['valid', 'reappears', 'absent']) {
    const p = page(), gate = pause(p, 'roster');
    const pending = p.poll();
    await gate.started;
    const full = {homes: [homes[0], otherHome]};
    p.relay.roster = () => ({homes: [otherHome]});
    const rows = scenario === 'valid' ? [other] : [item, other];
    await deliverPending(p, rows);
    if (scenario !== 'valid') {
      assert.deepEqual(p.events, []);
      if (scenario === 'reappears') p.relay.roster = () => full;
      await deliverPending(p, rows);
    }
    assert.deepEqual(p.log.acks, [rows.map(m => m.id)]);
    assert.deepEqual(p.session.messages.map(m => m.id), scenario === 'reappears' ? ['m1', 'm2'] : ['m2']);
    gate.resume(full);
    await pending;
    assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
    assert.deepEqual(JSON.parse(p.storage.value), p.session);
  }
});

test('repeated overlap with an absent sender does not starve a valid message', async () => {
  const p = page(), {otherHome, other} = secondSender();
  p.relay.roster = () => ({homes: [otherHome]});
  const first = await holdInbox(p, [item, other]);
  const second = await holdInbox(p, [item, other]);
  await first();
  assert.deepEqual(p.events, []);
  const third = await holdInbox(p, [item, other]);
  const fourth = await holdInbox(p, [item, other]);
  await third();
  assert.deepEqual(p.log.acks, [['m1', 'm2']]);
  assert.deepEqual(p.session.messages.map(m => m.id), ['m2']);
  await second();
  await fourth();
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
});

test('a disputed batch stays pending even when its overlapping read has already ended', async () => {
  const {otherHome, other} = secondSender();
  for (const fault of ['quota', 'empty', 'none']) {
    for (const olderFirst of [true, false]) {
      const p = writerPage();
      const full = () => ({homes: [homes[0], otherHome]});
      p.relay.roster = full;
      const older = await holdInbox(p, fault === 'empty' ? [] : [item]);
      p.relay.roster = () => ({homes: [otherHome]});
      const newer = await holdInbox(p, [item, other]);
      if (!olderFirst) await newer();
      p.storage.fail = fault === 'quota';
      await older();
      p.storage.fail = false;
      if (olderFirst) await newer();
      const accepted = olderFirst && fault === 'none';
      assert.deepEqual(p.log.acks, accepted ? [['m1']] : []);
      assert.deepEqual(JSON.parse(p.storage.value).messages.map(m => m.id), accepted ? ['m1'] : []);
      p.relay.roster = full;
      assert.deepEqual(await deliverPending(p, [item, other]), accepted ? ['m2'] : ['m1', 'm2']);
      assert.deepEqual(p.log.acks.flat(), ['m1', 'm2']);
      assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1', 'm2']);
    }
  }
});

function writerPage() {
  const seed = {...account(), cloud: {agent: {}, other: {}}, messages: [], taskMeta: {}};
  seed.webHome.cert = {payload: {expires_at: start + 86400}};
  return page(seed);
}

function pause(p, step) {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  p.relay[step] = () => { started.resolve(); return reply.promise; };
  return {started: started.promise, resume: (value = {}) => reply.resolve(value)};
}

test('sibling sends and task writes preserve committed history before, during and after the ACK', async () => {
  for (const action of ['send', 'task']) {
    for (const phase of ['ack', 'complete', 'in-flight']) {
      const p = writerPage(), sibling = p.tab();
      const incomingTask = message('t1', {task: {id: 'incoming', title: 'Existing'}});
      p.relay.inbox = () => ({messages: [item, incomingTask]});
      if (phase === 'complete') {
        await p.poll();
        await sibling[action]();
      } else {
        const gate = pause(p, phase === 'ack' ? 'ack' : action === 'task' ? 'create' : 'send');
        const pending = phase === 'ack' ? p.poll() : sibling[action]();
        await gate.started;
        await (phase === 'ack' ? sibling[action]() : p.poll());
        gate.resume();
        await pending;
      }
      const saved = JSON.parse(p.storage.value);
      assert.deepEqual(saved.messages.map(m => m.id), action === 'send' ? ['m1', 'm_fixture1'] : ['m1']);
      assert.equal(saved.taskMeta.incoming.title, 'Existing');
      if (action === 'task') assert.equal(saved.taskMeta.t_fixture1.title, 'To do');
      assert.deepEqual(sibling.session, saved);
      assert.equal(p.log.saves, 2);
      assert.deepEqual(p.log.acks, [['m1', 't1']]);
      assert.equal(p.log.paths.filter(([path]) => path === '/v2/send').length, 1);
    }
  }
});

test('adopting sibling history retires stale titles and leaves distinct rows for fresh delivery', async () => {
  const old = message('old', {task: {id: 'task', title: 'Old'}});
  const latest = message('new', {task: {id: 'task', title: 'New'}});
  for (const action of ['send', 'task']) {
    for (const stage of ['roster', 'inbox']) {
      const p = writerPage(), sibling = p.tab();
      const gate = pause(p, stage);
      const pending = p.poll();
      await gate.started;
      p.relay.roster = () => ({homes});
      p.relay.inbox = () => ({messages: [old, latest]});
      await sibling.poll();
      await p[action]();
      assert.equal(p.session.taskMeta.task.title, 'New');
      const before = p.events.slice();
      const calls = p.log.paths.length;
      gate.resume(stage === 'roster' ? {homes} : {messages: [old, item]});
      await pending;
      assert.equal(p.log.paths.length, calls);
      assert.deepEqual(p.events, before);
      assert.deepEqual(p.log.acks, [['old', 'new']]);
      assert.equal(p.tab().session.taskMeta.task.title, 'New');
      assert.deepEqual(await deliverPending(p, [old, latest, item]), ['m1']);
      const saved = p.tab().session;
      assert.equal(saved.taskMeta.task.title, 'New');
      assert.deepEqual(saved.messages.map(m => m.id), action === 'send' ? ['m_fixture1', 'm1'] : ['m1']);
      if (action === 'task') assert.equal(saved.taskMeta.t_fixture1.title, 'To do');
      assert.deepEqual(p.log.acks, [['old', 'new'], ['m1']]);
    }
  }
});

test('account replacement before a request or during directory lookup stops the send', async () => {
  for (const action of ['send', 'task']) {
    for (const snapshot of [null, JSON.stringify({...account(), handle: 'other'})]) {
      const p = writerPage();
      p.storage.value = snapshot;
      await assert.rejects(p[action](), /reload/i);
      assert.deepEqual(p.log.paths, []);
      assert.equal(p.storage.value, snapshot);
    }
  }
  const p = writerPage();
  const gate = pause(p, 'roster');
  const sending = p.send();
  await gate.started;
  p.replace(account());
  gate.resume();
  await assert.rejects(sending, /reload/i);
  assert.deepEqual(p.log.paths, [['/v2/identity/fixture', undefined]]);
});

test('a changed account during renewal or title sharing prevents subsequent requests', async () => {
  const p = page(), renew = pause(p, 'renew');
  const pending = p.send();
  await renew.started;
  p.storage.value = null;
  renew.resume();
  await assert.rejects(pending, /reload/i);
  assert.deepEqual(p.log.paths, [['/v2/home/cert', 'test']]);
  assert.equal(p.storage.value, null);

  const q = writerPage(), lookup = pause(q, 'roster');
  const creating = q.task();
  await lookup.started;
  const replacement = JSON.stringify({...account(), handle: 'other'});
  q.storage.value = replacement;
  lookup.resume({homes});
  await creating;
  assert.deepEqual(q.log.paths, [['/v2/task/create', 'test'], ['/v2/identity/fixture', undefined]]);
  assert.equal(q.storage.value, replacement);
  assert.match(q.notices[0], /task created.*sharing.*not confirmed/i);
});

test('a successful remote write followed by a failed local save is reported without replay', async () => {
  for (const action of ['send', 'task']) {
    for (const change of ['quota', 'logout', 'switch', 'sibling']) {
      const p = writerPage(), gate = pause(p, action === 'task' ? 'create' : 'send');
      const pending = p[action]();
      await gate.started;
      if (change === 'quota') p.storage.fail = true;
      if (change === 'logout') p.replace(null);
      if (change === 'switch') p.replace(account());
      if (change === 'sibling') p.storage.value = JSON.stringify({...account(), handle: 'new'});
      const before = p.storage.value;
      gate.resume();
      await pending;
      assert.equal(p.storage.value, before);
      assert.deepEqual(p.session.messages, []);
      assert.deepEqual(p.session.taskMeta, {});
      assert.equal(p.log.saves, 0);
      assert.equal(p.log.renders, 0);
      assert.deepEqual(p.log.paths.map(([path]) => path), action === 'task'
        ? ['/v2/task/create'] : ['/v2/identity/fixture', '/v2/send']);
      assert.match(p.notices[0], action === 'task' ? /task created.*could not be saved/i : /message sent.*could not be saved/i);
    }
  }
});

test('broadcast saves once, continues across quota failure and stops on account change or failed delivery', async () => {
  for (const mode of ['ok', 'quota', 'switch', 'dropped']) {
    const p = writerPage();
    const targets = [];
    p.relay.roster = () => ({homes: [{home_id: 'one', cert: crypto.certify(identity, {
      handle, home_id: 'one', agents: ['agent', 'other'], sign_key: author.sign_pub, box_key: author.box_pub,
    }, 60, start)}]});
    p.relay.send = ({to_agent}) => {
      targets.push(to_agent);
      if (mode === 'switch') p.storage.value = JSON.stringify({...account(), handle: 'new'});
      if (mode === 'quota') p.storage.fail = true;
      if (mode === 'dropped' && targets.length === 2) throw Error('Dropped');
    };
    await p.send('@here');
    assert.deepEqual(targets, mode === 'switch' ? ['agent'] : ['agent', 'other']);
    const saved = JSON.parse(p.storage.value);
    assert.equal(p.log.saves, ['ok', 'dropped'].includes(mode) ? 1 : 0);
    if (mode === 'ok') {
      assert.deepEqual(saved.messages.map(m => m.to), targets);
      assert.deepEqual(p.notices, []);
    } else if (mode === 'dropped') {
      assert.deepEqual(saved.messages.map(m => m.to), ['agent']);
      assert.match(p.notices[0], /1 of 2.*unconfirmed/i);
    } else {
      if (mode === 'switch') assert.equal(saved.handle, 'new');
      assert.match(p.notices[0], mode === 'quota' ? /2 of 2.*could not be saved/i : /1 of 2.*could not be saved/i);
    }
  }
});

async function heldBroadcast(p, held) {
  const startSend = Promise.withResolvers(), resume = Promise.withResolvers();
  const sent = [];
  const {otherHome} = secondSender();
  p.relay.roster = () => ({homes: [homes[0], otherHome]});
  p.relay.send = body => {
    sent.push(body);
    if (sent.length === held) { startSend.resolve(); return resume.promise; }
  };
  const sending = p.send('@here');
  await startSend.promise;
  const rx = message('reaction', {reaction: {for: sent[0].id, emoji: 'ok'}});
  return {sent, rx, finish: () => { resume.resolve({}); return sending; }};
}

test('a reaction to a confirmed recipient is saved before ACK while another send is pending', async () => {
  const p = writerPage();
  const {sent, rx, finish} = await heldBroadcast(p, 2);
  await deliverPending(p, [rx]);
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
  const during = p.tab().session.messages;
  assert.deepEqual(during.map(m => m.id), [sent[0].id]);
  assert.deepEqual(during[0].reactions, {ok: ['agent']});
  await finish();
  const after = p.tab().session.messages;
  assert.deepEqual(sent.map(m => m.to_agent), ['agent', 'other']);
  assert.deepEqual(after.map(m => m.id), sent.map(m => m.id));
  assert.deepEqual(after[0], during[0]);
  assert.deepEqual(p.log.acks, [['reaction']]);
  assert.equal(p.log.saves, 2);
});

test('a reaction ahead of the first send confirmation waits without holding unrelated messages', async () => {
  const p = writerPage();
  const {sent, rx, finish} = await heldBroadcast(p, 1);
  await deliverPending(p, [rx, item]);
  assert.deepEqual(p.log.acks, [['m1']]);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
  await finish();
  assert.deepEqual(await deliverPending(p, [rx, item]), ['reaction']);
  const saved = p.tab().session.messages;
  assert.deepEqual(saved.map(m => m.id), ['m1', ...sent.map(m => m.id)]);
  assert.deepEqual(saved[1].reactions, {ok: ['agent']});
  assert.deepEqual(p.log.acks, [['m1'], ['reaction']]);
});

test('a rejected local write leaves a broadcast reaction pending until storage recovers', async () => {
  const p = writerPage();
  const {sent, rx, finish} = await heldBroadcast(p, 2);
  p.storage.fail = true;
  await deliverPending(p, [rx]);
  await finish();
  assert.deepEqual(p.events, []);
  assert.deepEqual(p.session.messages, []);
  p.storage.fail = false;
  assert.deepEqual(await deliverPending(p, [rx]), ['reaction']);
  assert.deepEqual(p.log.acks, [['reaction']]);
  const saved = p.tab().session.messages;
  assert.equal(saved[0].id, sent[0].id);
  assert.deepEqual(saved[0].reactions, {ok: ['agent']});
  assert.equal(sent.length, 2);
});

test('reactions to confirmed and unconfirmed recipients in one poll have separate ACKs', async () => {
  const p = writerPage();
  const {sent, rx, finish} = await heldBroadcast(p, 2);
  const early = message('early', {reaction: {for: sent[1].id, emoji: 'later'}});
  await deliverPending(p, [early, rx]);
  assert.deepEqual(p.log.acks, [['reaction']]);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), [sent[0].id]);
  await finish();
  assert.deepEqual(await deliverPending(p, [early, rx]), ['early']);
  assert.deepEqual(p.log.acks, [['reaction'], ['early']]);
  const saved = p.tab().session.messages;
  assert.deepEqual(saved.map(m => m.id), sent.map(m => m.id));
  assert.deepEqual(saved.map(m => m.reactions), [{ok: ['agent']}, {later: ['agent']}]);
});

test('a broadcast reaction never promotes outgoing history into a replacement account', async () => {
  const p = writerPage();
  const {rx, finish} = await heldBroadcast(p, 2);
  const other = JSON.parse(p.storage.value);
  other.webHome.home_token = 'other';
  p.storage.value = JSON.stringify(other);
  p.replace(other);
  await deliverPending(p, [rx]);
  await finish();
  assert.deepEqual(p.events, []);
  assert.deepEqual(other.messages, []);
  assert.deepEqual(p.tab().session, other);
});

test('a task title survives quota failure and a form retry reuses the accepted task', async () => {
  const p = writerPage();
  const title = 'Recoverable title';
  const created = [], shared = [];
  p.relay.create = body => { created.push(body.id); };
  p.relay.send = body => { shared.push(body); };
  p.fields.taskTitle.value = title;
  p.storage.fail = true;
  for (let retry = 0; retry < 2; retry++) {
    await p.submit();
    assert.equal(p.fields.taskTitle.value, title);
    assert.equal(p.fields.btnAddTask.disabled, false);
    assert.equal(p.fields.btnAddTask.textContent, 'Retry title');
    assert.equal(p.fields.taskAssignee.disabled, true);
    assert.deepEqual(created, ['t_fixture1']);
    assert.deepEqual(shared, []);
    assert.deepEqual(p.tab().session.taskMeta, {});
    assert.match(p.notices.at(-1), /task created.*could not be saved/i);
  }
  p.storage.fail = false;
  await p.submit();
  assert.equal(p.fields.taskTitle.value, '');
  assert.equal(p.fields.btnAddTask.textContent, 'Add to-do');
  assert.equal(p.fields.taskAssignee.disabled, false);
  assert.deepEqual(created, ['t_fixture1']);
  assert.equal(shared.length, 1);
  const copy = shared[0].copies.find(c => c.to_home === 'one');
  const delivered = crypto.open(author, copy.envelope, device.sign_pub);
  assert.deepEqual(delivered.body.task, {id: 't_fixture1', title, to_agent: 'agent'});
  assert.equal(p.tab().session.taskMeta.t_fixture1.title, title);
});

test('a title retry follows its original account and never creates a second task', async () => {
  for (const change of ['history', 'logout', 'replacement', 'changed-home']) {
    const p = writerPage();
    p.fields.taskTitle.value = 'Private draft';
    p.storage.fail = true;
    const gate = pause(p, 'create');
    const first = p.submit();
    await gate.started;
    await p.submit();
    gate.resume();
    await first;
    assert.equal(p.fields.taskTitle.value, 'Private draft');
    p.storage.fail = false;
    const next = JSON.parse(p.storage.value);
    if (change === 'replacement') next.webHome.home_token = 'other';
    if (change === 'changed-home') next.webHome.home_id = 'moved';
    if (change === 'history') next.messages = [{id: 'incoming'}];
    p.storage.value = change === 'logout' ? null : JSON.stringify(next);
    p.storageChanged();
    assert.equal(p.fields.taskTitle.value, change === 'history' ? 'Private draft' : '');
    await p.submit();
    assert.equal(p.log.paths.filter(([path]) => path === '/v2/task/create').length, 1);
    if (change === 'history') {
      assert.deepEqual(p.tab().session.messages, next.messages);
      assert.equal(p.tab().session.taskMeta.t_fixture1.title, 'Private draft');
    } else {
      assert.deepEqual(p.log.paths, [['/v2/task/create', 'test']]);
      assert.equal(p.storage.value, change === 'logout' ? null : JSON.stringify(next));
    }
  }
});

test('the accepted assignee stays selected through a pending create, redraw and edited title retry', async () => {
  const p = writerPage();
  const gate = pause(p, 'create');
  const shares = [];
  p.relay.send = body => { shares.push(body); };
  p.storage.fail = true;
  p.fields.taskTitle.value = 'First title';
  const creating = p.submit();
  await gate.started;
  const locked = p.fields.taskAssignee.disabled;
  if (!locked) p.fields.taskAssignee.value = 'other';
  delete p.session.cloud.agent;
  p.renderTasks();
  gate.resume();
  await creating;
  p.renderTasks();
  assert.deepEqual([locked, p.fields.taskAssignee.disabled, p.fields.taskAssignee.value], [true, true, 'agent']);
  p.fields.taskTitle.value = 'Edited title';
  p.fields.taskTitle.onchange?.();
  p.storage.fail = false;
  await p.submit();
  assert.equal(p.log.paths.filter(([path]) => path === '/v2/task/create').length, 1);
  assert.deepEqual(shares.map(s => s.to_agent), ['agent']);
  assert.equal(p.tab().session.taskMeta.t_fixture1.title, 'Edited title');
  assert.equal(p.fields.taskAssignee.disabled, false);
});

test('an initial task creation error keeps the form editable and makes no local change', async () => {
  const p = writerPage();
  p.fields.taskTitle.value = 'Try again';
  p.relay.create = () => { throw Error('No connection'); };
  await p.submit();
  assert.equal(p.fields.taskTitle.value, 'Try again');
  assert.equal(p.fields.taskTitle.readOnly, false);
  assert.equal(p.fields.taskAssignee.value, 'agent');
  assert.equal(p.fields.taskAssignee.disabled, false);
  assert.equal(p.fields.btnAddTask.textContent, 'Add to-do');
  assert.deepEqual(p.events, []);
});

test('explicitly clearing the retry field or signing out discards only the local title', async () => {
  for (const action of ['clear', 'logout']) {
    const p = writerPage();
    p.fields.taskTitle.value = 'Private draft';
    p.storage.fail = true;
    await p.submit();
    assert.equal(p.fields.taskTitle.value, 'Private draft');
    if (action === 'clear') {
      p.fields.taskTitle.value = '';
      p.fields.taskTitle.onchange?.();
    } else p.logout();
    assert.equal(p.fields.taskTitle.value, '');
    assert.equal(p.fields.btnAddTask.textContent, 'Add to-do');
    assert.equal(p.fields.taskAssignee.disabled, false);
    assert.deepEqual(p.log.paths, [['/v2/task/create', 'test']]);
  }
});
