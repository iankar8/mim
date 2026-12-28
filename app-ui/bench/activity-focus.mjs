// node app-ui/bench/activity-focus.mjs with esbuild and Preact 11 installed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { build } from 'esbuild';

// Give real Preact inputs a focus target. Hold passive effects until the next tick.
class Element extends EventTarget {
  constructor(name, data = '') {
    super();
    Object.assign(this, { localName: name, nodeType: name ? 1 : 3, childNodes: [], data, style: {}, value: '' });
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { const list = this.parentNode?.childNodes; return list?.[list.indexOf(this) + 1] || null; }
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
globalThis.document = { createElementNS: (_, tag) => new Element(tag), createTextNode: data => new Element(null, data) };
globalThis.window = new EventTarget();
globalThis.location = { hash: '', search: '' };
const posts = [];
globalThis.fetch = async (path, init) => {
  if (init.body) posts.push([path, JSON.parse(init.body)]);
  return { status: 200, json: async () => ({ ok: true }) };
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
const root = new Element('root');
const inputs = node => node.localName === 'input' ? [node] : node.childNodes.flatMap(inputs);
const search = () => inputs(root).find(n => n['aria-label'] === 'Search messages');
const key = (target, key, mods = {}) => target.dispatchEvent(
  Object.assign(new Event('keydown', { cancelable: true }), { key, ...mods }));
function type(text) {
  const field = document.activeElement;
  field.value += text;
  field.dispatchEvent(new Event('input'));
}
function enter() {
  // Simulate implicit submission only when the active input belongs to the form.
  const field = document.activeElement;
  if (key(field, 'Enter') && field.parentNode.localName === 'form') {
    field.parentNode.dispatchEvent(new Event('submit', { cancelable: true }));
  }
}
function draw(searchOpen) {
  render(h(mod.exports.ActivityView, {
    s: { handle: 'sample', agents: { codex: { state: 'up' } } }, messages: [], held: [],
    activeFilter: 'all', searchOpen, setSearchOpen: draw, setMsg() {}, onRefresh() {},
  }), root);
}
draw(false);
await tick();
const draft = inputs(root).find(n => n['aria-label']?.startsWith('Message an agent'));
draft.focus();
type('draft');
await tick();

// Simulate the parent's Command-F transition, then type before the next paint.
draw(true);
const box = search();
type('p');
const immediate = [draft.value, box.value];
draft.focus();
key(window, 'f', { metaKey: true });
const repeat = [document.activeElement === box, box.selectionStart, box.selectionEnd];
draft.focus();
await tick();
assert.deepEqual({ immediate, repeat, keptLaterFocus: document.activeElement === draft }, {
  immediate: ['draft', 'p'], repeat: [true, 0, 1], keptLaterFocus: true,
});
draw(true);
for (const mods of [{}, { ctrlKey: true }, { metaKey: true, altKey: true }]) key(window, 'f', mods);
key(window, '1', { metaKey: true });
assert.equal(document.activeElement === draft, true);
key(window, 'F', { metaKey: true });
assert.equal(document.activeElement === box, true);
assert.equal(key(box, 'Escape'), false);
await tick();
assert.equal(search().value, '');
assert.equal(key(box, 'Escape'), false);
await tick();
assert.equal(search(), undefined);
assert.equal(draft.value, 'draft');
draft.focus();
draw(true);
assert.equal(search().value, '');
type('query');
await Promise.resolve();
enter();
await tick();
assert.deepEqual(posts, []);
assert.equal(search().value, 'query');
assert.equal(draft.value, 'draft');
draft.focus();
enter();
await tick();
assert.deepEqual(posts, [['/api/send', { from: 'me', to: '@sample/codex', text: 'draft' }]]);
assert.equal(draft.value, '');
assert.equal(search().value, 'query');
render(null, root);
console.log(JSON.stringify({ immediate, repeat, posts, ok: true }));
