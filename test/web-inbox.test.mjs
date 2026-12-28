import test from 'node:test';
import assert from 'node:assert/strict';
import html from '../relay/web-app.mjs';
import * as crypto from '../relay/crypto.mjs';

// Run the actual browser poll with isolated state, a synthetic relay and a controlled clock.
const source = html.slice(html.indexOf('async function pollInbox()'), html.indexOf('async function sendEncrypted('));
const persistence = html.slice(html.indexOf('function loadState()'), html.indexOf('function toast('));
const webHome = html.slice(html.indexOf('async function ensureWebHome()'), html.indexOf('function cloudPromptFor('));
const cloudWriters = html.slice(html.indexOf('async function connectCloud('), html.indexOf('async function startVmConnect('));
const writers = html.slice(html.indexOf('async function sendEncrypted('), html.indexOf('function renderFeed()'));
const sendForm = html.slice(html.indexOf("$('sendForm').onsubmit"), html.indexOf("$('taskForm').onsubmit"));
const taskForm = html.slice(html.indexOf("$('taskForm').onsubmit"), html.indexOf("$('pairForm').onsubmit"));
const taskView = html.slice(html.indexOf('function renderTasks()'), html.indexOf('function renderAll()'));
const signOut = html.slice(html.indexOf("$('btnLogout').onclick"), html.indexOf("$('customForm').onsubmit"));
const makePage = new Function('localStorage', 'document', 'C', 'api', 'render', 'Date', 'toast', 'navigator', 'AbortSignal', `
  const currentView = 'activity', selectedTarget = 'agent';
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
    taskCount: {}, taskList: {}, btnLogout: {}, sendText: {}, sendForm: {}, btnSend: {}, sendErr: {}};
  const $ = id => fields[id];
  const window = {get indexedDB() { return navigator.indexedDB; }, addEventListener(name, fn) { this[name] = fn; }};
  let relayTasks = [], activePanel, vmTimer;
  const renderAll = () => {}, confirm = () => true, clearInterval = () => {};
  const renderConnectPanel = () => {}, refreshHomes = async () => navigator.refresh?.();
  ${cloudWriters}
  ${taskView}
  ${signOut}
  ${sendForm}
  ${taskForm}
  return { session: state, poll: pollInbox, replace(next) { state = next; },
    fields, submit: () => fields.taskForm.onsubmit({preventDefault() {}}),
    submitSend: () => fields.sendForm.onsubmit({preventDefault() {}}),
    renderTasks, logout: fields.btnLogout.onclick, connectCloud, revokeCloud,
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

// A synthetic transaction with an empty store. Follow the browser's callback
// order and expose no method for writing credentials into the lock database.
function fixtureStore(abortAfterRead = false) {
  return {open() {
    const request = {result: {
      close() {},
      transaction(store, mode) {
        assert.equal(store, 'mutex');
        assert.equal(mode, 'readwrite');
        const tx = {objectStore: () => ({get() {
          const read = {};
          queueMicrotask(() => {
            read.onsuccess();
            if (abortAfterRead) tx.onabort?.();
            else tx.oncomplete?.();
          });
          return read;
        }})};
        return tx;
      },
    }};
    queueMicrotask(() => request.onsuccess());
    return request;
  }};
}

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
  const api = async (path, body, token, signal) => {
    log.paths.push([path, token]);
    if (path === '/v2/identity/fixture') return relay.roster();
    if (path === '/v2/inbox') return relay.inbox();
    if (path === '/v2/ack') { events.push('ack ' + token); log.acks.push(body.ids); return relay.ack(); }
    if (path === '/v2/send') return relay.send?.(body) ?? {};
    if (path === '/v2/task/create') return relay.create?.(body) ?? {};
    if (path === '/v2/cloud/create') return relay.provision?.(body) ?? {
      home_id: 'new', box_key: author.box_pub, sign_key: author.sign_pub, setup_id: 'setup', code: 'code',
    };
    if (path === '/v2/cloud/activate') return relay.activate?.(body) ?? {home_id: 'new'};
    if (path === '/v2/cloud/list') return relay.list?.(signal) ?? {cloud_agents: []};
    if (path === '/v2/cloud/revoke') return relay.revoke?.(body) ?? {};
    if (path === '/v2/home/cert') return relay.renew?.() ?? {};
    throw Error('Unexpected request');
  };
  const browser = {indexedDB: fixtureStore()};
  const tab = () => makePage(storage, doc, C, api, render, {now: () => relay.now * 1000}, msg => notices.push(msg),
    browser, {timeout: ms => browser.timeout?.(ms) ?? AbortSignal.timeout(ms)});
  return {...tab(), tab, storage, relay, doc, log, events, notices, browser};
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

function writerPage(extra = {}) {
  const seed = {...account(), cloud: {agent: {}, other: {}}, messages: [], taskMeta: {}, ...extra};
  seed.webHome.cert = {payload: {expires_at: start + 86400}};
  return page(seed);
}

function pause(p, step) {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  p.relay[step] = () => { started.resolve(); return reply.promise; };
  return {started: started.promise, resume: (value = {}) => reply.resolve(value)};
}

test('a sibling disconnect and accepted task both survive in either completion order', async () => {
  for (const first of ['disconnect', 'task']) {
    const p = writerPage(), sibling = p.tab(), incoming = p.tab();
    const create = pause(p, 'create'), revoke = pause(p, 'revoke');
    p.fields.taskTitle.value = 'Original';
    p.fields.taskAssignee.value = 'me';
    const task = p.submit(), disconnect = sibling.revokeCloud('other');
    await Promise.all([create.started, revoke.started]);
    p.relay.inbox = () => ({messages: [item, message('t2', {task: {id: 'other', title: 'Incoming'}})]});
    await incoming.poll();
    if (first === 'disconnect') {
      revoke.resume(); await disconnect;
      create.resume(); await task;
    } else {
      create.resume(); await task;
      revoke.resume(); await disconnect;
    }
    const saved = p.tab().session;
    assert.equal(saved.taskMeta.t_fixture1?.title, 'Original');
    assert.equal(saved.taskMeta.other.title, 'Incoming');
    assert.deepEqual(saved.messages.map(m => m.id), ['m1']);
    assert.deepEqual(saved.cloud, {agent: {}});
    assert.deepEqual(p.log.acks, [['m1', 't2']]);
    assert.equal(p.log.paths.filter(([path]) => path === '/v2/task/create').length, 1);
    assert.equal(p.log.paths.filter(([path]) => path === '/v2/send').length, 1);
  }
});

test('quota retry keeps its accepted ID through both disconnect and connect, and uses the verified directory', async () => {
  const p = writerPage(), sibling = p.tab(), create = pause(p, 'create');
  p.fields.taskTitle.value = 'Original';
  const task = p.submit();
  await create.started;
  await sibling.revokeCloud('other');
  p.storage.fail = true;
  create.resume();
  await task;
  assert.equal(p.fields.taskTitle.value, 'Original');
  assert.equal(p.fields.btnAddTask.textContent, 'Retry title');
  assert.deepEqual(p.tab().session.taskMeta, {});
  p.storage.fail = false;
  await sibling.connectCloud('newagent');
  p.storageChanged();
  p.relay.roster = () => ({homes: [homes[0], {home_id: 'new', cert: {}}]});
  const sends = [];
  p.relay.send = body => { sends.push(body); };
  await p.submit();
  assert.equal(p.log.paths.filter(([path]) => path === '/v2/task/create').length, 1);
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].copies.map(c => c.to_home), ['one']);
  const body = crypto.open(author, sends[0].copies[0].envelope, device.sign_pub).body;
  assert.deepEqual(body.task, {id: 't_fixture1', title: 'Original', to_agent: 'agent'});
  const saved = p.tab().session;
  assert.equal(saved.taskMeta.t_fixture1.title, 'Original');
  assert.equal(saved.cloud.newagent.home_id, 'new');
  assert.equal(saved.cloud.other, undefined);
});

test('late link activation merges other bindings and accepted titles, but never replaces a newer link', async () => {
  for (const conflict of [false, true]) {
    const p = writerPage(), sibling = p.tab(), gate = pause(p, 'activate');
    const linking = p.connectCloud('newagent');
    await gate.started;
    await sibling.task();
    await sibling.revokeCloud('other');
    if (conflict) {
      const newer = JSON.parse(p.storage.value);
      newer.cloud.newagent = {home_id: 'replacement'};
      p.storage.value = JSON.stringify(newer);
    }
    gate.resume({home_id: 'original'});
    if (conflict) await assert.rejects(linking, /reload/i);
    else await linking;
    const saved = p.tab().session;
    assert.equal(saved.taskMeta.t_fixture1?.title, 'To do');
    assert.equal(saved.cloud.other, undefined);
    assert.equal(saved.cloud.newagent.home_id, conflict ? 'replacement' : 'original');
  }
});

async function competingActivation(p, agent = 'other', response = {}, change = () => {}) {
  const gate = pause(p, 'activate');
  const pending = p.connectCloud(agent, p.session.cloud[agent]);
  await gate.started;
  const saved = JSON.parse(p.storage.value);
  saved.cloud[agent] = {agent, home_id: 'sibling'};
  saved.taskMeta.other = {title: 'Sibling title'};
  change(saved);
  p.storage.value = JSON.stringify(saved);
  gate.resume({ok: true, agent, home_id: 'new', mcp_url: 'https://fixture.invalid/mcp',
    rest_url: 'https://fixture.invalid/rest', ...response});
  return {pending, saved};
}

test('a late create or rotation can retain its live link with one owner lookup on conflict', async () => {
  for (const agent of ['newagent', 'other']) {
    const p = writerPage({account_token: 'owner'});
    p.relay.list = () => ({cloud_agents: [{agent: 'unrelated', home_id: 'elsewhere'}, {agent, home_id: 'new'}]});
    const {pending} = await competingActivation(p, agent);
    await pending;
    const saved = p.tab().session;
    assert.equal(saved.cloud[agent].home_id, 'new');
    assert.equal(saved.cloud[agent].mcp_url, 'https://fixture.invalid/mcp');
    assert.equal(saved.taskMeta.other.title, 'Sibling title');
    assert.equal(p.log.saves, 1);
    assert.deepEqual(p.log.paths, ['create', 'activate', 'list'].map(name => ['/v2/cloud/' + name, 'owner']));
  }
});

test('a conflicting activation cannot replace a live, ambiguous or unverified link', async () => {
  const own = {agent: 'other', home_id: 'new'}, sibling = {...own, home_id: 'sibling'};
  for (const rows of [[], [sibling], [own, sibling], [own, own], [own, null], [own, {}],
    [own, {agent: 'different', home_id: 'new'}], [own, {agent: 'different', home_id: 'sibling'}], 'bad', null]) {
    const p = writerPage({account_token: 'owner'});
    p.relay.list = () => { if (!rows) throw Error('Offline'); return {cloud_agents: rows}; };
    const {pending, saved} = await competingActivation(p);
    await assert.rejects(pending, /reload/i);
    assert.deepEqual(p.tab().session, saved);
    assert.equal(p.log.paths.filter(([path]) => path === '/v2/cloud/list').length, 1);
    assert.equal(p.log.saves, 0);
  }
});

test('an invalid activation, changed account or missing binding cannot initiate recovery', async () => {
  for (const [response, change] of [[{ok: false}], [{home_id: 'different'}], [{agent: 'different'}],
    [{mcp_url: null}], [{rest_url: ''}],
    [{}, s => delete s.cloud.other], [{}, s => { s.account_token = 'another'; }],
    [{}, s => { s.webHome.home_id = 'moved'; }]]) {
    const p = writerPage({account_token: 'owner'});
    const {pending, saved} = await competingActivation(p, 'other', response, change);
    await assert.rejects(pending, /reload/i);
    assert.deepEqual(p.tab().session, saved);
    assert.equal(p.log.paths.length, 2);
    assert.equal(p.log.saves, 0);
  }
});

test('the conflict lookup rechecks the exact binding, identity and timeout before saving', async () => {
  for (const change of ['history', 'binding', 'token', 'home', 'logout', 'timeout', 'quota']) {
    const p = writerPage({account_token: 'owner'}), controller = new AbortController();
    p.browser.timeout = ms => { assert.ok(ms > 0 && ms <= 5000); return controller.signal; };
    const gate = pause(p, 'list');
    const {pending, saved} = await competingActivation(p);
    await Promise.race([gate.started, pending]);
    saved.messages.push({id: 'sibling-message'});
    if (change === 'binding') saved.cloud.other.created_at = 123;
    if (change === 'token') saved.account_token = 'another';
    if (change === 'home') saved.webHome.home_token = 'changed';
    if (change === 'timeout') controller.abort();
    if (change === 'quota') p.storage.fail = true;
    p.storage.value = change === 'logout' ? null : JSON.stringify(saved);
    const before = p.storage.value;
    gate.resume({cloud_agents: [{agent: 'other', home_id: 'new'}]});
    if (change === 'history') {
      await pending;
      assert.equal(p.tab().session.cloud.other.home_id, 'new');
      assert.deepEqual(p.tab().session.messages, saved.messages);
    } else {
      await assert.rejects(pending, change === 'quota' ? /quota/i : /reload/i);
      assert.equal(p.storage.value, before);
    }
    assert.equal(p.log.paths.length, 3);
    assert.equal(p.log.saves, change === 'history' ? 1 : 0);
  }
});

test('a changed link cannot be revoked or rotated by its stale management panel', async () => {
  const p = writerPage(), shown = p.session.cloud.other;
  const newer = JSON.parse(p.storage.value);
  newer.cloud.other = {home_id: 'replacement'};
  p.storage.value = JSON.stringify(newer);
  await assert.rejects(p.revokeCloud('other', shown), /reload/i);
  await assert.rejects(p.connectCloud('other', shown), /reload/i);
  assert.deepEqual(p.log.paths, []);
  assert.deepEqual(p.tab().session, newer);
});

test('rotation preserves history and a late disconnect cannot delete a replacement link', async () => {
  const p = writerPage(), sibling = p.tab(), gate = pause(p, 'revoke');
  const pending = p.revokeCloud('other');
  await gate.started;
  await sibling.task();
  await sibling.connectCloud('other', sibling.session.cloud.other);
  gate.resume();
  await assert.rejects(pending, /reload/i);
  const saved = p.tab().session;
  assert.equal(saved.cloud.other.home_id, 'new');
  assert.equal(saved.taskMeta.t_fixture1.title, 'To do');
  assert.equal(p.log.paths.filter(([path]) => path === '/v2/cloud/activate').length, 1);
});

function installLocks(p) {
  const held = new Set(), names = [];
  p.browser.locks = {
    async request(name, options, run) {
      if (name === 'aim_web_account_v1') {
        assert.equal(options.mode, 'exclusive');
        return run({name});
      }
      assert.equal(options.ifAvailable, true);
      names.push(name);
      if (held.has(name)) return run(null);
      held.add(name);
      try { return await run({name}); } finally { held.delete(name); }
    },
  };
  return {held, names};
}

test('same-name cloud edits do not queue or race, while another agent can still connect', async () => {
  for (const first of ['revoke', 'activate']) {
    const p = writerPage(), sibling = p.tab(), gate = pause(p, first);
    const {held, names} = installLocks(p);
    const rotate = tab => tab.connectCloud(' @OtHeR ', tab.session.cloud.other);
    const pending = first === 'revoke' ? p.revokeCloud('other') : rotate(p);
    await gate.started;
    const calls = p.log.paths.length;
    await assert.rejects(first === 'revoke' ? rotate(sibling) : sibling.revokeCloud('other'), /another tab/i);
    assert.equal(p.log.paths.length, calls);
    assert.equal(p.log.saves, 0);
    delete p.relay[first];
    await sibling.connectCloud('another');
    assert.equal(names[0], names[1]);
    assert.notEqual(names[0], names[2]);
    assert.equal(held.size, 1);
    gate.resume(first === 'revoke' ? {revoked: ['old']} : {home_id: 'replacement'});
    await pending;
    assert.equal(held.size, 0);
    assert.equal(p.log.saves, 2);
    const {cloud} = p.tab().session;
    assert.equal(cloud.other?.home_id, first === 'revoke' ? undefined : 'replacement');
    assert.equal(cloud.another.home_id, 'new');
  }
});

test('the lock covers only link writes and releases before refresh, with one save per ordinary edit', async () => {
  for (const supported of [false, true]) {
    const p = writerPage(), locks = supported && installLocks(p);
    let refreshes = 0;
    p.browser.refresh = () => { if (supported) assert.equal(locks.held.size, 0); refreshes++; };
    await p.connectCloud('other');
    assert.equal(p.log.saves, 0);
    await p.connectCloud('newagent');
    await p.connectCloud('newagent', p.session.cloud.newagent);
    await p.revokeCloud('newagent');
    assert.equal(p.log.saves, 3);
    assert.equal(refreshes, 3);
    assert.equal(p.log.paths.length, 5);
    if (supported) {
      assert.equal(locks.names.length, 3);
      assert.equal(new Set(locks.names).size, 1);
      assert.ok(locks.names[0].includes(handle));
    }
  }
});

test('link edits recheck account, home and exact binding when the browser grants the lock', async () => {
  for (const change of ['session', 'home', 'token', 'identity', 'rotation', 'local']) {
    const p = writerPage(), grant = Promise.withResolvers();
    p.browser.locks = {request: (name, options, run) => grant.promise.then(() => run({name}))};
    const pending = p.revokeCloud('other');
    const next = JSON.parse(p.storage.value);
    if (change === 'session') p.replace(next);
    if (change === 'home') next.webHome.home_id = 'other';
    if (change === 'token') next.account_token = 'changed';
    if (change === 'identity') next.identity = crypto.newIdentity();
    if (change === 'rotation') next.cloud.other = {home_id: 'replacement'};
    if (change === 'local') p.session.cloud.other.home_id = 'replacement';
    p.storage.value = JSON.stringify(next);
    grant.resolve();
    await assert.rejects(pending, /reload/i);
    assert.deepEqual(p.log.paths, []);
    assert.equal(p.log.saves, 0);
  }
});

test('permission or abort failures never replay a link operation outside its lock', async () => {
  for (const stage of ['denied', 'cancelled', 'request', 'after-save']) {
    const p = writerPage(), error = new DOMException('Stopped', stage === 'denied' ? 'SecurityError' : 'AbortError');
    p.browser.locks = {async request(name, options, run) {
      if (stage === 'request' || stage === 'after-save') await run({name});
      throw error;
    }};
    if (stage === 'request') p.relay.revoke = () => { throw error; };
    await assert.rejects(p.revokeCloud('other'), e => e === error);
    assert.equal(p.log.paths.length, stage === 'request' || stage === 'after-save' ? 1 : 0);
    assert.equal(p.log.saves, stage === 'after-save' ? 1 : 0);
  }
});

test('without locks, only an explicitly revoked replacement can be removed after a sibling edit', async () => {
  for (const mode of ['removed', 'older', 'malformed', 'missing-id', 'identity', 'home']) {
    const p = writerPage(), gate = pause(p, 'revoke');
    const pending = p.revokeCloud('other');
    await gate.started;
    const next = JSON.parse(p.storage.value);
    next.cloud.other = mode === 'missing-id' ? {agent: 'other'} : {home_id: 'new'};
    next.taskMeta.kept = {title: 'Existing'};
    if (mode === 'identity') next.identity = crypto.newIdentity();
    if (mode === 'home') next.webHome.home_token = 'changed';
    p.storage.value = JSON.stringify(next);
    gate.resume({revoked: mode === 'older' ? ['old'] : mode === 'malformed' ? 'new' : ['new']});
    if (mode === 'removed') { await pending; delete next.cloud.other; }
    else await assert.rejects(pending, /reload/i);
    assert.deepEqual(p.tab().session, next);
    assert.equal(p.log.saves, mode === 'removed' ? 1 : 0);
    assert.equal(p.log.paths.length, 1);
  }
});

test('a failed local link save leaves the previous binding and task history intact', async () => {
  for (const action of ['rotate', 'disconnect']) {
    const p = writerPage();
    await p.task();
    const saved = p.tab().session;
    p.storage.fail = true;
    await assert.rejects(action === 'rotate' ? p.connectCloud('other', p.session.cloud.other) :
      p.revokeCloud('other'), /quota/i);
    assert.deepEqual(p.session, saved);
    assert.deepEqual(p.tab().session, saved);
  }
});

test('cloud and accepted task writes reject an account, home, metadata or malformed roster replacement', async () => {
  for (const action of ['create', 'revoke', 'provision']) {
    for (const change of ['account', 'identity', 'home', 'token', 'unknown', 'malformed']) {
      const p = writerPage(), gate = pause(p, action);
      const operation = action === 'create' ? p.task() :
        action === 'revoke' ? p.revokeCloud('other') : p.connectCloud('newagent');
      await gate.started;
      const next = JSON.parse(p.storage.value);
      delete next.cloud.other;
      if (change === 'account') next.account_token = 'different';
      if (change === 'identity') next.identity = crypto.newIdentity();
      if (change === 'home') next.webHome.home_id = 'moved';
      if (change === 'token') next.webHome.home_token = 'changed';
      if (change === 'unknown') next.preference = true;
      if (change === 'malformed') next.cloud = [];
      p.storage.value = JSON.stringify(next);
      gate.resume({home_id: 'new', box_key: author.box_pub, sign_key: author.sign_pub});
      if (action === 'create') await operation;
      else await assert.rejects(operation, /reload/i);
      assert.deepEqual(p.tab().session, next);
      assert.equal(p.log.saves, 0);
      assert.equal(p.log.paths.length, 1);
    }
  }
});

test('adopting only sibling history preserves a pending lookup and the next inbox read', async () => {
  for (const action of ['send', 'task']) {
    const p = writerPage(), gate = pause(p, 'roster'), original = p.session.cloud;
    const operation = p[action]();
    await gate.started;
    p.relay.roster = () => ({homes});
    await p.tab().poll();
    await p.connectCloud('other'); // Open an existing link without editing it.
    assert.equal(p.session.cloud, original);
    assert.deepEqual(p.session.messages.map(m => m.id), ['m1']);
    const inbox = pause(p, 'inbox'), pending = p.poll();
    await inbox.started;
    gate.resume({homes});
    await operation;
    inbox.resume({messages: [message('m2', {text: 'Second'})]});
    await pending;
    assert.deepEqual(p.log.acks, [['m1'], ['m2']]);
    assert.equal(p.log.paths.filter(([path]) => path === '/v2/send').length, 1);
    const saved = p.tab().session;
    assert.deepEqual(saved.messages.map(m => m.id), action === 'send' ? ['m1', 'm_fixture1', 'm2'] : ['m1', 'm2']);
    if (action === 'task') assert.equal(saved.taskMeta.t_fixture1.title, 'To do');
  }
});

test('a disconnect or rotation invalidates a directory response even after a local action adopts it', async () => {
  for (const action of ['send', 'task']) {
    for (const change of ['unseen', 'disconnect', 'rotate']) {
      const p = writerPage(), gate = pause(p, 'roster'), original = p.session.cloud;
      const operation = p[action]();
      await gate.started;
      const sibling = p.tab();
      if (change === 'rotate') await sibling.connectCloud('agent', sibling.session.cloud.agent);
      else await sibling.revokeCloud('agent');
      if (change !== 'unseen') {
        await p.connectCloud('other');
        assert.notEqual(p.session.cloud, original);
      }
      gate.resume({homes});
      if (action === 'send') await assert.rejects(operation, /reload/i);
      else await operation;
      assert.equal(p.log.paths.some(([path]) => path === '/v2/send'), false);
      if (action === 'task') assert.equal(p.tab().session.taskMeta.t_fixture1.title, 'To do');
    }
  }
});

test('broadcast records an accepted send but stops before a target disconnected during delivery', async () => {
  const p = writerPage(), gate = pause(p, 'send');
  p.relay.roster = () => ({homes: [{home_id: 'one', cert: crypto.certify(identity, {
    handle, home_id: 'one', agents: ['agent', 'other'], sign_key: author.sign_pub, box_key: author.box_pub,
  }, 60, start)}]});
  const operation = p.send('@here');
  await gate.started;
  await p.tab().revokeCloud('other');
  await p.connectCloud('newagent');
  gate.resume();
  await operation;
  assert.equal(p.log.paths.filter(([path]) => path === '/v2/send').length, 1);
  const saved = p.tab().session;
  assert.deepEqual(saved.messages.map(m => m.to), ['agent']);
  assert.equal(saved.cloud.other, undefined);
  assert.equal(saved.cloud.newagent.home_id, 'new');
});

test('an accepted title adopting a disconnect retires a poll that used the earlier directory', async () => {
  const p = writerPage(), inbox = pause(p, 'inbox'), create = pause(p, 'create');
  const polling = p.poll(), creating = p.task();
  await Promise.all([inbox.started, create.started]);
  await p.tab().revokeCloud('agent');
  p.relay.roster = () => ({homes: []});
  create.resume();
  await creating;
  inbox.resume({messages: [item]});
  await polling;
  assert.deepEqual(p.log.acks, []);
  assert.deepEqual(p.tab().session.messages, []);
  assert.equal(p.tab().session.taskMeta.t_fixture1.title, 'To do');
  p.relay.roster = () => ({homes});
  p.relay.inbox = () => ({messages: [item]});
  await p.poll();
  assert.deepEqual(p.log.acks, [['m1']]);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
});

for (const action of ['disconnect', 'rotate']) {
  test('a local link edit (' + action + ') retires old inbox reads even if the local save fails', async () => {
    for (const step of ['inbox', 'roster']) {
      for (const quota of [false, true]) {
        const p = writerPage(), gate = pause(p, step);
        const pending = p.poll();
        await gate.started;
        p.storage.fail = quota;
        const edit = action === 'disconnect' ? p.revokeCloud('agent') : p.connectCloud('agent', p.session.cloud.agent);
        if (quota) await assert.rejects(edit, /quota/i);
        else await edit;
        p.storage.fail = false;
        const afterEdit = p.storage.value;
        gate.resume(step === 'inbox' ? {messages: [item]} : {homes});
        await pending;
        assert.deepEqual(p.log.acks, []);
        assert.equal(p.log.opened, 0);
        assert.equal(p.storage.value, afterEdit);
        assert.equal(p.log.paths.filter(([path]) => path === '/v2/inbox').length, step === 'inbox' ? 1 : 0);
        p.relay.roster = () => ({homes});
        p.relay.inbox = () => ({messages: [item]});
        await p.poll();
        assert.deepEqual(p.log.acks, [['m1']]);
        assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
        assert.deepEqual(p.tab().session.cloud, JSON.parse(afterEdit).cloud);
      }
    }
  });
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
    } else await p.logout();
    assert.equal(p.fields.taskTitle.value, '');
    assert.equal(p.fields.btnAddTask.textContent, 'Add to-do');
    assert.equal(p.fields.taskAssignee.disabled, false);
    assert.deepEqual(p.log.paths, [['/v2/task/create', 'test']]);
  }
});

// Hold just the local transaction. Network requests must never hold this lock.
function accountLocks(p) {
  const pending = [];
  let inside = false;
  p.browser.locks = {request(name, options, run) {
    if (name.startsWith('mim.cloud:')) return run({name});
    assert.equal(name, 'aim_web_account_v1');
    assert.equal(options.mode, 'exclusive');
    const result = Promise.withResolvers();
    pending.push(() => {
      assert.equal(inside, false);
      try {
        inside = true;
        const value = run({name});
        assert.equal(value?.then, undefined, 'only a synchronous local commit may hold the lock');
        result.resolve(value);
      } catch (e) { result.reject(e); } finally { inside = false; }
    });
    return result.promise;
  }};
  const set = p.storage.setItem.bind(p.storage), remove = p.storage.removeItem.bind(p.storage);
  p.storage.setItem = (...args) => { assert.ok(inside, 'unguarded write'); set(...args); };
  p.storage.removeItem = (...args) => { assert.ok(inside, 'unguarded sign-out'); remove(...args); };
  return async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(pending.length, 'expected an account lock request');
    pending.shift()();
  };
}

test('all account writers serialize their commits while an earlier receipt is still pending', async () => {
  const p = writerPage(), grant = accountLocks(p), second = p.tab(), ack = pause(p, 'ack');
  const receiving = p.poll(), sending = second.send();
  await grant();
  await ack.started;
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
  await grant();
  await sending;
  const creating = p.task();
  await grant();
  await creating;
  const revoking = second.revokeCloud('other');
  await grant();
  await revoking;
  const connecting = second.connectCloud('extra');
  await grant();
  await connecting;
  ack.resume();
  await receiving;
  const final = p.tab().session;
  assert.deepEqual(final.messages.map(m => m.id), ['m1', 'm_fixture1']);
  assert.equal(final.taskMeta.t_fixture1.title, 'To do');
  assert.equal(final.cloud.extra.home_id, 'new');
  assert.equal(final.cloud.other, undefined);
  const logout = second.logout();
  await grant();
  await logout;
  assert.equal(p.storage.value, null);
});

test('an account or home replacement while queued never receives the old tab’s write or ACK', async () => {
  for (const action of ['poll', 'send', 'task', 'logout']) {
    for (const change of ['logout', 'account', 'home']) {
      const p = writerPage(), grant = accountLocks(p);
      const op = p[action]();
      await new Promise(resolve => setImmediate(resolve));
      const next = JSON.parse(p.storage.value);
      if (change === 'account') next.account_token = 'replacement';
      if (change === 'home') next.webHome.home_token = 'new';
      const expected = p.storage.value = change === 'logout' ? null : JSON.stringify(next);
      await grant();
      await op;
      assert.equal(p.storage.value, expected);
      assert.deepEqual(p.log.acks, []);
      assert.equal(p.log.saves, 0);
      if (action === 'task') assert.deepEqual(p.log.paths.map(([path]) => path), ['/v2/task/create']);
    }
  }
});

test('storage events adopt the latest committed history and stop polling after sibling logout', async () => {
  const p = writerPage(), sibling = p.tab();
  await p.poll();
  sibling.storageChanged();
  assert.deepEqual(sibling.session.messages.map(m => m.id), ['m1']);
  const later = message('second', {text: 'Later'});
  p.relay.inbox = () => ({messages: [later]});
  await sibling.poll();
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1', 'second']);
  assert.deepEqual(p.log.acks, [['m1'], ['second']]);
  await p.logout();
  sibling.storageChanged();
  const calls = p.log.paths.length;
  await sibling.poll();
  assert.equal(p.log.paths.length, calls);
  assert.equal(p.storage.value, null);
});

test('denied locks and dropped writes cannot confirm an unsaved reply, and recovery saves exactly once', async () => {
  for (const fault of ['denied', 'discarded']) {
    const p = writerPage(), set = p.storage.setItem;
    if (fault === 'denied') p.browser.locks = {request: async () => { throw Error('Denied'); }};
    if (fault === 'discarded') p.storage.setItem = () => {};
    await p.poll();
    assert.deepEqual(p.events, []);
    assert.deepEqual(p.session.messages, []);
    assert.deepEqual(p.tab().session.messages, []);
    assert.match(p.notices[0], /retry/i);
    delete p.browser.locks;
    p.storage.setItem = set;
    await p.poll();
    assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
    assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
  }
});

test('a stale logout cannot delete a sibling’s replacement account', async () => {
  const p = writerPage();
  const next = JSON.parse(p.storage.value);
  next.account_token = 'replacement';
  p.storage.value = JSON.stringify(next);
  await p.logout();
  assert.deepEqual(p.tab().session, next);
});

test('a failed certificate save does not silently promote an uncommitted home', async () => {
  const p = page(), before = JSON.parse(p.storage.value);
  p.storage.fail = true;
  await assert.rejects(p.send(), /quota/i);
  assert.deepEqual(p.session, before);
  assert.deepEqual(p.tab().session, before);
});

test('a late duplicate receipt cannot undo a newer send or a sibling’s committed reply', async () => {
  const p = writerPage(), ack = pause(p, 'ack');
  p.relay.inbox = () => ({messages: [item, item]});
  const first = p.poll();
  await ack.started;
  const sibling = p.tab();
  const follow = message('m2', {text: 'Second reply'});
  p.relay.inbox = () => ({messages: [item, follow]});
  p.relay.ack = () => ({ok: true});
  await sibling.poll();
  await sibling.send();
  const durable = p.storage.value;
  ack.resume({ok: true});
  await first;
  assert.equal(p.storage.value, durable);
  assert.deepEqual(p.log.acks, [['m1'], ['m1', 'm2']]);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1', 'm2', 'm_fixture1']);
});

test('a poll queued behind a local send leaves its stale page pending for safe redelivery', async () => {
  const p = writerPage(), grant = accountLocks(p);
  const sending = p.send();
  await new Promise(resolve => setImmediate(resolve));
  const queued = p.poll();
  await grant();
  await sending;
  await grant();
  await queued;
  assert.deepEqual(p.log.acks, []);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m_fixture1']);
  const retry = p.poll();
  await grant();
  await retry;
  assert.deepEqual(p.log.acks, [['m1']]);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m_fixture1', 'm1']);
});

test('a queued reaction commit consumes only the confirmed sends included in its snapshot', async () => {
  const p = writerPage();
  const {sent, rx, finish} = await heldBroadcast(p, 2);
  const grant = accountLocks(p);
  p.relay.inbox = () => ({messages: [rx]});
  const polling = p.poll();
  await new Promise(resolve => setImmediate(resolve));
  const sending = finish();
  await grant();
  await polling;
  assert.deepEqual(p.log.acks, [['reaction']]);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), [sent[0].id]);
  await grant();
  await sending;
  const saved = p.tab().session.messages;
  assert.deepEqual(saved.map(m => m.id), sent.map(m => m.id));
  assert.deepEqual(saved[0].reactions, {ok: ['agent']});
  assert.equal(p.log.saves, 2);
});

test('a logout after the write but before the lock promise settles prevents a stale ACK', async () => {
  const p = writerPage();
  p.browser.locks = {async request(name, options, run) {
    const result = run({name});
    assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
    p.storage.value = null;
    p.storageChanged();
    return result;
  }};
  await p.poll();
  assert.equal(p.storage.value, null);
  assert.deepEqual(p.log.acks, []);
  assert.equal(p.log.saves, 1);
  assert.equal(p.log.renders, 0);
});

test('a full inbox with a broadcast reaction never acknowledges a reply evicted before its first save', async () => {
  const p = writerPage({cloud: {agent: {}, other: {}, third: {}}});
  p.relay.roster = () => ({homes: [{home_id: 'one', cert: crypto.certify(identity, {
    handle, home_id: 'one', agents: ['agent', 'other', 'third'], sign_key: author.sign_pub, box_key: author.box_pub,
  }, 60, start)}]});
  const sent = [], paused = Promise.withResolvers(), resume = Promise.withResolvers();
  p.relay.send = body => {
    sent.push(body.id);
    if (sent.length === 3) { paused.resolve(); return resume.promise; }
  };
  const sending = p.send('@here');
  await paused.promise;
  const replies = Array.from({length: 99}, (_, i) => ({...item, id: 'reply' + i}));
  const reaction = message('reaction', {reaction: {for: sent[0], emoji: 'ok'}});
  p.relay.inbox = () => ({messages: [...replies, reaction]});
  await p.poll();
  const saved = p.tab().session.messages;
  const received = saved.filter(m => m.id.startsWith('reply')).map(m => m.id);
  assert.deepEqual(received, replies.map(m => m.id));
  assert.deepEqual(saved.find(m => m.id === sent[0])?.reactions, {ok: ['agent']});
  assert.deepEqual(p.log.acks, [[...received, 'reaction']]);
  resume.resolve();
  await sending;
  assert.deepEqual(p.tab().session.messages.filter(m => sent.includes(m.id)).map(m => m.id), sent);
});

test('a sender joining between directory and inbox gets a fresh verified lookup before ACK', async () => {
  const p = writerPage();
  let joined = false;
  p.relay.roster = () => ({homes: joined ? homes : [homes[1]]});
  p.relay.inbox = () => { joined = true; return {messages: [item]}; };
  await p.poll();
  assert.deepEqual(p.log.paths.map(([path]) => path), ['/v2/identity/fixture', '/v2/inbox', '/v2/identity/fixture', '/v2/ack']);
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
});

test('a missing sender gets one fresh lookup per batch, even with multiple unknown rows', async () => {
  const p = writerPage();
  p.relay.roster = () => ({homes: []});
  p.relay.inbox = () => ({messages: [item, {...item, id: 'm2', from_home: 'absent'}]});
  await p.poll();
  assert.equal(p.log.paths.filter(([path]) => path.startsWith('/v2/identity/')).length, 2);
  assert.deepEqual(p.log.acks, [['m1', 'm2']]);
  assert.equal(p.log.opened, 0);
  assert.equal(p.log.saves, 0);
});

test('an unreliable fresh directory leaves unknown rows pending without crossing sessions', async () => {
  for (const mode of ['offline', 'invalid', 'logout', 'home', 'replacement']) {
    const p = writerPage();
    let reads = 0;
    p.relay.roster = () => {
      if (!reads++) return {homes: []};
      if (mode === 'offline') throw Error('offline');
      if (mode === 'invalid') return {homes: [null]};
      if (mode === 'logout') p.replace(null);
      if (mode === 'home') p.session.webHome = {...p.session.webHome};
      if (mode === 'replacement') p.replace({...p.session});
      return {homes};
    };
    await p.poll();
    assert.equal(reads, 2, mode);
    assert.deepEqual(p.log.acks, [], mode);
    assert.equal(p.log.saves, 0, mode);
    assert.deepEqual(p.tab().session.messages, [], mode);
  }
});

test('a late mutex abort cannot hide a committed reply on redelivery', async () => {
  const p = writerPage();
  p.browser.indexedDB = fixtureStore(true);
  await p.poll();
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
  p.browser.indexedDB = fixtureStore();
  await p.poll();
  assert.deepEqual(p.events, ['save test', 'render test', 'ack test', 'ack test']);
  assert.deepEqual(p.tab().session.messages.map(m => m.id), ['m1']);
});

test('an unavailable, blocked or aborted transaction never runs an unguarded or late writer', async () => {
  for (const mode of ['missing', 'permission', 'blocked', 'aborted']) {
    const p = writerPage();
    if (mode === 'missing') delete p.browser.indexedDB;
    if (mode === 'permission') p.browser.indexedDB.open = () => { throw Error('Denied'); };
    if (mode === 'blocked' || mode === 'aborted') {
      const open = fixtureStore().open;
      p.browser.indexedDB.open = () => {
        const request = open();
        if (mode === 'blocked') {
          // Simulate a delayed successful open after the blocked notification.
          const later = request.result.transaction;
          request.result.transaction = (...args) => { p.browser.late = true; return later(...args); };
          const blocked = {};
          queueMicrotask(() => { blocked.onblocked(); blocked.onsuccess(); });
          request.onsuccess = () => {};
          blocked.result = request.result;
          return blocked;
        }
        request.result.transaction = () => {
          const tx = {objectStore: () => ({get: () => ({})})};
          queueMicrotask(() => tx.onabort());
          return tx;
        };
        return request;
      };
    }
    await p.poll();
    assert.deepEqual(p.events, [], mode);
    assert.equal(p.browser.late, undefined, mode);
    assert.match(p.notices[0], /storage.*retry/i);
    assert.deepEqual(p.tab().session.messages, []);
    p.browser.indexedDB = fixtureStore();
    await p.poll();
    assert.deepEqual(p.events, ['save test', 'render test', 'ack test']);
  }
});

test('a claimed handle with an unsaved account keeps a manual recovery export and never signs up twice', async () => {
  const auth = html.slice(html.indexOf("$('signupForm').onsubmit"), html.indexOf("$('btnLogout').onclick"));
  const signupPage = new Function('localStorage', 'navigator', 'api', 'download', `
    const STORAGE_KEY = 'aim_web_account_v1', PLACEHOLDERS = new Set();
    let savedState;
    ${persistence}
    let state = loadState();
    const C = {newIdentity: () => ({pub: 'synthetic-public', priv: 'synthetic-private'})};
    const fields = {signupForm: {}, signupErr: {hidden: true}, btnSignup: {}, inHandle: {value:'claimed'},
      btnSignupBackup: {hidden: true}, restoreFile: {}, btnBackup: {}};
    const $ = id => fields[id], toast = () => {};
    const URL = {createObjectURL: blob => blob, revokeObjectURL() {}};
    const document = {createElement: () => ({click(){ download(this.download, this.href); }})};
    ${auth}
    return {fields, submit: () => fields.signupForm.onsubmit({preventDefault(){}})};
  `);
  for (const reason of ['denied', 'quota', 'sibling', 'rejected']) {
    const local = {value: null, getItem() { return this.value; }, setItem(key, value) {
      if (reason === 'quota') throw Error('Full');
      this.value = value;
    }};
    const browser = {locks: {request(name, options, run) {
      if (reason === 'denied') throw Error('Denied');
      return run({name});
    }}};
    const requests = [], downloads = [];
    const p = signupPage(local, browser, async (path, body) => {
      requests.push(path);
      if (reason === 'rejected') throw Error('Handle taken');
      if (reason === 'sibling') local.value = '{"handle":"other"}';
      return {handle: body.handle, account_token: 'synthetic'};
    }, (filename, blob) => downloads.push({filename, blob}));
    await p.submit();
    assert.equal(downloads.length, 0, 'never download automatically');
    assert.equal(p.fields.signupErr.hidden, false);
    if (reason === 'rejected') {
      assert.equal(p.fields.btnSignupBackup.hidden, true);
      assert.equal(p.fields.btnSignup.disabled, false);
      continue;
    }
    assert.equal(p.fields.btnSignupBackup.hidden, false, reason);
    assert.match(p.fields.signupErr.textContent, /recovery key/i);
    assert.equal(p.fields.btnSignup.disabled, true);
    await p.submit();
    assert.deepEqual(requests, ['/v2/signup']);
    p.fields.btnSignupBackup.onclick();
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].filename, 'mim-recovery-claimed.json');
    const {exported_at, ...data} = JSON.parse(await downloads[0].blob.text());
    assert.ok(Date.parse(exported_at));
    assert.deepEqual(data, {version: 2, handle: 'claimed', account_token: 'synthetic', cloud: {},
      identity: {pub: 'synthetic-public', priv: 'synthetic-private'}});
    assert.equal(local.value, reason === 'sibling' ? '{"handle":"other"}' : null);
  }
});

for (const scenario of ['unchanged', 'edit', 'logout', 'replacement']) {
  test('a late accepted send clears only its own unchanged draft after the queued commit (' + scenario + ')', async () => {
    const p = writerPage(), grant = accountLocks(p);
    p.fields.sendText.value = 'Original';
    const pending = p.submitSend();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.log.paths.filter(([path]) => path === '/v2/send').length, 1);
    assert.equal(p.fields.btnSend.disabled, true);
    if (scenario === 'logout' || scenario === 'replacement') {
      const next = {...p.session, account_token: 'replacement'};
      p.storage.value = scenario === 'logout' ? null : JSON.stringify(next);
      p.storageChanged();
      if (scenario === 'replacement') p.replace(next);
    }
    const newText = scenario === 'edit' ? 'Another note' : 'Original';
    p.fields.sendText.value = newText;
    await grant();
    await pending;
    assert.equal(p.fields.sendText.value, scenario === 'unchanged' ? '' : newText, scenario);
    assert.equal(p.fields.btnSend.disabled, false);
    assert.equal(p.log.saves, ['edit', 'unchanged'].includes(scenario) ? 1 : 0);
  });
}
