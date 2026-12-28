// node app-ui/bench/activity-search.mjs with esbuild and Preact 11 installed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { build } from 'esbuild';

// Exercise the shipped Preact event handlers without a browser or network access.
class Element extends EventTarget {
  constructor(name, data = '') {
    super();
    Object.assign(this, { localName: name, nodeType: name ? 1 : 3, childNodes: [], data, style: {}, value: '' });
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { const list = this.parentNode?.childNodes; return list?.[list.indexOf(this) + 1] || null; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map(n => n.textContent).join(''); }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
  focus() { document.activeElement = this; }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  remove() {
    const list = this.parentNode?.childNodes;
    if (list) list.splice(list.indexOf(this), 1);
    this.parentNode = null;
  }
  insertBefore(node, before) {
    if (node === before) return;
    node.remove();
    node.parentNode = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
  }
}
globalThis.document = {
  createElementNS: (_, tag) => new Element(tag),
  createTextNode: data => new Element(null, data),
};
globalThis.location = { hash: '', search: '' };
globalThis.window = new EventTarget();
const reactions = [];
globalThis.fetch = async (path, init) => {
  if (path === '/api/react') reactions.push(JSON.parse(init.body));
  return { status: path === '/api/react' ? 200 : 503, json: async () => ({}) };
};
const src = resolve(import.meta.dirname, '../src');
const bundle = await build({
  entryPoints: [src + '/components/ActivityView.tsx'],
  alias: { react: src + '/preact-shim.ts', 'lucide-react': src + '/components/lucide-slim.tsx' },
  jsx: 'automatic', jsxImportSource: 'preact', bundle: true, write: false, format: 'cjs', external: ['preact'],
});
const require = createRequire(import.meta.url);
const mod = {};
new Function('module', 'require', bundle.outputFiles[0].text)(mod, require);
const { h, render, options } = require('preact');
options.requestAnimationFrame = setImmediate;
const vnode = options.vnode;
let rows = 0;
options.vnode = v => {
  if (v.props.className === 'bub-time') rows++;
  vnode?.(v);
};

const root = new Element('root');
const find = (match, node = root) => [
  ...(match(node) ? [node] : []),
  ...node.childNodes.flatMap(child => find(match, child)),
];
const byClass = name => find(n => (n.className || n.class || '').split(' ').includes(name));
const message = (id, text) => ({
  id, text, at: Date.UTC(2026, 6, 23, 17, 20), from: '@sample/codex', to: '@sample/me', thread: 'codex',
});
const initial = [message('a', 'Project ΟΣ'), message('b', 'Project ΟΣΑ')];
const props = {
  s: { handle: 'sample', agents: { codex: { state: 'up' } } }, messages: initial, held: [],
  activeFilter: 'all', searchOpen: true, setSearchOpen(open) { draw({ searchOpen: open }); },
  setMsg() {}, onRefresh() {},
};
function draw(change = {}) {
  Object.assign(props, change);
  render(h(mod.exports.ActivityView, { ...props }), root);
}
function edit(field, value) {
  field.value = value;
  field.dispatchEvent(new Event('input'));
}
draw();
await tick();
const box = find(n => n['aria-label'] === 'Search messages')[0];
const draft = byClass('act-comp')[0].childNodes.find(n => n.localName === 'input');
const type = text => edit(box, text);
const count = () => byClass('act-search-count')[0].textContent;
edit(draft, 'Unsent reply');
type('pr');
await tick();
assert.equal(count(), '2 of 2');
rows = 0;
type('project');
await tick();
assert.equal(rows, 0, 'No message row should render for a stable non-empty prefix');
assert.equal(document.activeElement, box);
window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'f', metaKey: true }));
assert.equal(box.selectionEnd, 7);

// A transient narrower edit and its replacement can arrive before Preact commits.
type('project absent');
type('project ο');
await tick();
assert.equal(count(), '2 of 2');
assert.equal(box.value, 'project ο');
type('project ΟΣ');
await tick();
assert.equal(count(), '1 of 2');
assert.equal(byClass('bub-body')[0].textContent, initial[0].text);
type('project ΟΣΑ');
await tick();
assert.equal(byClass('bub-body')[0].textContent, initial[1].text);
type('missing');
await tick();
type('missing more');
await tick();
assert.ok(root.textContent.includes('No messages matching "missing more".'));

// A parent refresh must use the latest text, including an edit that kept every old match.
type('pr');
await tick();
type('pro');
draw({ messages: [...initial, message('c', 'Private note')] });
await tick();
assert.equal(count(), '2 of 3');
assert.equal(box.value, 'pro');
draw({ activeFilter: 'friends' });
await tick();
assert.equal(count(), '0 of 0');

// The visible row count stays one even when the emoji reply no longer matches.
const emoji = { ...message('reaction', '👍'), in_reply_to: 'a', status_note: 'pr' };
draw({ activeFilter: 'all', messages: [initial[0], emoji] });
type('pr');
await tick();
assert.ok(root.textContent.includes('👍'));
type('pro');
await tick();
assert.equal(count(), '1 of 2');
assert.ok(!root.textContent.includes('👍'));
let refreshed = 0;
draw({ onRefresh: () => refreshed++ });
type('proj');
await tick();
find(n => n['aria-label'] === 'Add reaction')[0].dispatchEvent(new Event('click'));
await tick();
find(n => n.role === 'menuitem')[0].dispatchEvent(new Event('click'));
await tick();
assert.deepEqual(reactions, [{ id: 'a', emoji: '👍' }]);
assert.equal(refreshed, 1);

const council = ['codex', 'claude'].map(agent => ({
  ...message(agent, 'Project plan'), from: '@sample/me', to: '@sample/' + agent,
  batch_id: 'batch', batch_label: '/council',
}));
draw({ messages: council });
type('project');
await tick();
assert.equal(byClass('council-card').length, 1);
assert.equal(byClass('council-model-pill').length, 2);
type('project plan');
await tick();
assert.equal(count(), '1 of 2');
assert.equal(byClass('council-model-pill').length, 2);

// A malformed reply can fold into itself. The empty-state text still tracks each edit.
draw({ messages: [{ ...emoji, in_reply_to: emoji.id, status_note: 'project' }] });
type('pr');
await tick();
assert.equal(count(), '0 of 1');
type('pro');
await tick();
assert.ok(root.textContent.includes('No messages matching "pro".'));

// In winter Phoenix and Denver agree on the current offset but not a July message.
process.env.TZ = 'America/Phoenix';
draw({ messages: initial });
type('pr');
await tick();
const phoenix = byClass('bub-time')[0].textContent;
process.env.TZ = 'America/Denver';
type('pro');
await tick();
assert.notEqual(byClass('bub-time')[0].textContent, phoenix);
const escape = () => box.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
escape();
await tick();
assert.equal(box.value, '');
assert.equal(count(), '2');
escape();
await tick();
assert.equal(byClass('act-search').length, 0);
assert.equal(draft.value, 'Unsent reply');
render(null, root);
console.log(JSON.stringify({ ok: true, stablePrefixRows: 0 }));
