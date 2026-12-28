// Run node app-ui/bench/activity-suggestions.mjs with esbuild and Preact 11 installed.
// Exercise the shipped component and hooks with a small in-memory DOM and mocked fetch.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { build } from 'esbuild';

const src = resolve(import.meta.dirname, '../src');
const bundle = await build({
  entryPoints: [src + '/components/ActivityView.tsx'],
  alias: { react: src + '/preact-shim.ts', 'lucide-react': src + '/components/lucide-slim.tsx' },
  jsx: 'automatic', jsxImportSource: 'preact', bundle: true, write: false, format: 'cjs', external: ['preact'],
});
const require = createRequire(import.meta.url);
const { h, render, options } = require('preact');
class Element extends EventTarget {
  constructor(name) {
    super();
    this.localName = name;
    this.nodeType = name ? 1 : 3;
    this.childNodes = [];
    this.style = {};
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { const list = this.parentNode?.childNodes; return list?.[list.indexOf(this) + 1] || null; }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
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
  createElementNS: (_, name) => new Element(name),
  createTextNode: data => Object.assign(new Element(), { data }),
};
globalThis.window = new EventTarget();
globalThis.location = { search: '', hash: '' };
const mod = {};
new Function('module', 'require', bundle.outputFiles[0].text)(mod, require);
const { ActivityView } = mod.exports;

let timer, calls = 0, rows = 0;
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms === 600) timer = fn;
  else return timeout(fn, ms, ...args);
};
options.requestAnimationFrame = setImmediate;
const vnode = options.vnode;
options.vnode = v => {
  if (v.props.className === 'bub-time') rows++;
  vnode?.(v);
};
let reply = [];
const actions = [];
globalThis.fetch = async (path, init) => {
  if (path !== '/api/suggestions') {
    actions.push([path, JSON.parse(init.body)]);
    return { status: 200, json: async () => ({ ok: true }) };
  }
  calls++;
  const suggestions = structuredClone(reply);
  return { status: suggestions === null ? 503 : 200, json: async () => ({ suggestions }) };
};
function refresh(items) {
  reply = items;
  window.dispatchEvent(new Event('aim-suggestions-refresh'));
}
const root = new Element('root');
const find = (name, node = root) => [
  ...(node.className === name || node.class === name ? [node] : []),
  ...node.childNodes.flatMap(child => find(name, child)),
];
const banners = () => find('col-copy').map(node => node.title);
const a = { kind: 'collision', id: 'a', title: 'First' };
const b = { kind: 'sync_pair', id: 'b', title: 'Pair' };
const other = { kind: 'task', id: 't', title: 'Hidden' };
const messages = [{ id: 'm', at: 1700000000000, from: '@sample/codex', to: '@sample/me', text: 'Hello' }];
const props = {
  s: { handle: 'sample', agents: { codex: { state: 'up' } } }, messages,
  activeFilter: 'all', held: [], setMsg() {}, onRefresh() {},
};
render(h(ActivityView, props), root);
assert.equal(rows, 1);
await tick();
assert.equal(calls, 1);
timer();
await tick();
refresh([other]);
await tick();
assert.equal(calls, 3);
assert.equal(rows, 1, 'Empty and unrelated suggestions should leave the message list alone');

refresh([a]);
refresh([other]);
await tick();
assert.deepEqual(banners(), []);
refresh([]);
refresh([other, a, b, { ...a, id: 'c', title: 'Third' }]);
await tick();
assert.deepEqual(banners(), ['First', 'Pair']);
find('col-x')[0].dispatchEvent(new Event('click'));
await tick();
assert.deepEqual(banners(), ['Pair', 'Third']);
refresh(null);
await tick();
assert.deepEqual(banners(), ['Pair', 'Third']);
refresh([a, { ...b, title: 'Renamed', subtitle: 'Details' }]);
await tick();
assert.deepEqual(banners(), ['Renamed · Details']);
find('col-act')[0].dispatchEvent(new Event('click'));
await tick();
assert.deepEqual(actions, [['/api/suggestions/dismiss', { id: 'a' }], ['/api/suggestions/exec', { id: 'b' }]]);
assert.deepEqual(banners(), []);
refresh([{ ...b, id: 'new' }]);
await tick();
assert.deepEqual(banners(), ['Pair']);
refresh([other]);
await tick();
assert.deepEqual(banners(), []);
assert.equal(calls, 11);
render(null, root);

// A successful empty refresh still needs to update a changed local day or zone.
const winter = Date.UTC(2026, 10, 23, 17, 20);
const summer = Date.UTC(2026, 6, 23, 17, 20);
let now = winter;
globalThis.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};
const labels = name => find(name).map(node => node.childNodes.map(c => c.data).join(''));
const clock = at => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const dated = [summer, winter].map(at => ({ ...messages[0], id: String(at), at }));
process.env.TZ = 'America/New_York';
render(h(ActivityView, { ...props, messages: dated }), root);
await tick();
assert.match(labels('when')[1], /^Today /);
now += 86400000;
refresh([]);
await tick();
assert.doesNotMatch(labels('when')[1], /^Today /);
process.env.TZ = 'America/Los_Angeles';
refresh([other]);
await tick();
assert.deepEqual(labels('bub-time'), [clock(summer), clock(winter)]);

// An independent render may intervene. Phoenix and Denver agree in winter only.
process.env.TZ = 'America/Phoenix';
render(h(ActivityView, { ...props, messages: dated }), root);
const phoenix = labels('bub-time');
process.env.TZ = 'America/Denver';
assert.equal(phoenix[1], clock(winter));
assert.notEqual(phoenix[0], clock(summer));
globalThis.Intl = undefined;
refresh([]);
await tick();
assert.deepEqual(labels('bub-time'), [clock(summer), clock(winter)]);
const stableRows = rows;
refresh([]);
await tick();
assert.equal(rows, stableRows);
render(null, root);
console.log('Activity suggestion refreshes passed');
