import assert from 'node:assert/strict';
import test from 'node:test';
import html from '../relay/web-app.mjs';

// Exercise the shipped click handlers and renderers without a browser dependency.
const part = (start, end) => html.slice(html.indexOf(start), html.indexOf(end));
const mount = new Function('document', 'state', 'agents', `
  const $ = id => document.getElementById(id);
  const remoteHomes = [{ agents }], relayTasks = [{ id: 'task', to_agent: 'codex' }];
  let activePanel = null, selectedTarget = '@here', view = 'tasks';
  const setView = next => { view = next; };
  ${part('const CLOUD_BOTS =', 'const $ =')}
  ${part('function agentBadge(', 'async function api(')}
  ${part('function allConnectedAgents()', '// --- Auth wiring ---')}
  renderAll();
  return () => [selectedTarget, view];
`);

class Element {
  children = [];
  get childNodes() { return this.children; }
  scrollHeight = 120;
  classList = { toggle: (name, on) => {
    const classes = new Set(this.className.split(' '));
    if (on) classes.add(name); else classes.delete(name);
    this.className = [...classes].join(' ');
  }};
  append(...items) { this.children.push(...items); }
  appendChild(item) { this.append(item); }
  focus() { this.focused = true; }
  set innerHTML(value) {
    this.markup = value;
    this.children = [];
    this.options = [...value.matchAll(/<option value="([^"]+)"/g)].map(([, value]) => ({ value }));
    this.value = this.options[0]?.value;
  }
}

function page() {
  const elements = {};
  const $ = id => elements[id] ??= new Element();
  const agents = ['codex', 'lab_bot'];
  const state = {
    handle: 'tester', account_token: 'fixture', cloud: {},
    messages: [{ id: 'old', from: 'codex', text: 'Original', at: 1 }],
    taskMeta: { task: { title: 'Original title' } },
  };
  const selection = mount({ getElementById: $, createElement: () => new Element() }, state, agents);
  const chip = name => $('targetChips').children.find(el => el.textContent === name).onclick();
  const last = () => $('feed').children.at(-1).children.at(-1).children;
  return { $, state, agents, selection, chip, last };
}

test('switch and repeat keep message and task nodes, focus, labels and scroll', () => {
  const { $, selection, chip } = page();
  const row = $('feed').children[0], tasks = $('taskList').children[0];
  $('sendText').value = 'Draft';
  for (const name of ['@lab_bot', '@lab_bot', '@here']) {
    $('feed').scrollTop = 0;
    chip(name);
    assert.equal($('feed').children[0], row);
    assert.equal($('taskList').children[0], tasks);
    assert.equal($('sendText').focused, true);
    assert.equal($('sendText').value, 'Draft');
    assert.equal($('feed').scrollTop, $('feed').scrollHeight);
    assert.equal($('compTo').textContent, name);
    assert.equal($('activeTargetLabel').textContent, name === '@here' ? '· All agents' : '· lab_bot');
    assert.deepEqual($('targetChips').children.filter(el => el.className === 'tchip on').map(el => el.textContent), [name]);
  }
  $('sideRoster').children[0].onclick();
  assert.deepEqual(selection(), ['@codex', 'activity']);
  assert.equal($('feed').children[0], row);
});

test('click exposes pending reactions, changed titles and same-size replacement history', () => {
  const { $, state, chip, last } = page();
  state.messages[0].reactions = { '👍': ['codex'] };
  chip('@here');
  assert.equal(last()[2].children[0].title, '@codex');
  state.messages[0].reactions['👍'].push('lab_bot');
  chip('@codex');
  assert.equal(last()[2].children[0].title, '@codex, @lab_bot');
  state.taskMeta.task = { title: 'Updated' };
  chip('@codex');
  assert.equal($('taskList').children[0].children[0].children[1].children[0].textContent, 'Updated');
  state.messages = [{ id: 'new', from: 'codex', text: 'Replacement', at: 2 }];
  chip('@here');
  assert.equal(last()[1].textContent, 'Replacement');
  state.messages.push({ id: 'more', from: 'codex', text: 'Appended', at: 3 });
  chip('@here');
  assert.equal(last()[1].textContent, 'Appended');
});

test('equal-sized roster changes revalidate a departed target and refresh assignees', () => {
  const { $, agents, selection, chip } = page();
  agents[1] = 'claude';
  chip('@lab_bot');
  assert.equal(selection()[0], '@here');
  assert.deepEqual($('taskAssignee').options.map(o => o.value), ['me', 'codex', 'claude']);
  chip('@claude');
  assert.equal($('activeTargetLabel').textContent, '· Claude Code');
});

test('a time zone change refreshes local message times once', () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    const { chip, last } = page();
    const time = () => new Date(1).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const previous = last()[0];
    assert.ok(previous.markup.includes(time()));
    process.env.TZ = 'America/Los_Angeles';
    chip('@lab_bot');
    const updated = last()[0];
    assert.ok(updated.markup.includes(time()));
    assert.notEqual(updated, previous);
    chip('@codex');
    assert.equal(last()[0], updated);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});
