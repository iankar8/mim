// Run node --expose-gc app-ui/bench/markdown-plain.mjs using the activity-input bench's esbuild and Preact.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { stop, transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const clicks = [];
function load(file, stubs = {}) {
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const { code } = transformSync(source, {
    loader: 'tsx', jsx: 'automatic', jsxImportSource: 'preact', format: 'cjs',
  });
  const mod = {};
  new Function('module', 'require', code)(mod, name => stubs[name] ?? require(name));
  return mod.exports;
}

const { MarkdownText } = load('components/MarkdownText.tsx', {
  react: load('preact-shim.ts'),
  'lucide-react': {},
  '../sounds': { openExternalUrl: url => clicks.push(url) },
});
stop();

function render(text, allowLinks = true) {
  const view = new MarkdownText({}).render({ text, allowLinks });
  return view.type(view.props).props.children ?? [];
}

// Keep text-node boundaries visible. Joining strings could hide empty or split runs.
function shape(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(shape);
  const { type, props } = node;
  if (props.onClick) {
    assert.equal(type, 'button');
    props.onClick();
    assert.equal(clicks.at(-1), props.title);
  }
  return [typeof type === 'string' ? type : 'fragment', shape(props.children)];
}

function check(text, children, urls = [], allowLinks = true) {
  clicks.length = 0;
  assert.deepEqual(shape(render(text, allowLinks)), [['p', children]]);
  assert.deepEqual(clicks, urls);
}

assert.deepEqual(render(''), []);
const raw = '🧪e\u0301 [**raw**](javascript:noop(1)) [x](bad:*) \ud800';
check(raw + '\r\n*unfinished `open', [raw + '\n*unfinished `open']);
check(raw + '`x`***😀***z', [raw, ['code', 'x'], ['strong', ['em', ['😀']]], 'z']);
check('**before *inner* end**', [['strong', ['before ', ['em', ['inner']], ' end']]]);
check('`x``y`', [['code', 'x'], ['code', 'y']]);

const url = 'https://example.invalid/a(b)';
const target = 'https://example.invalid/other';
const text = 'See ' + url + '), [go *now*](' + target + ')!';
const label = ['go ', ['em', ['now']]];
check(text, ['See ', ['button', url], '), ', ['button', label], '!'], [url, target]);
check(text, ['See ', ['span', url], '), ', ['fragment', [label, ' (', ['span', target], ')']], '!'], [], false);
check('[' + url + '](' + url + ')', [['span', url]], [], false);

// Inputs are already flat and live at both collections. Inspect the output only
// after measuring, as reading a string can flatten its backing representation.
const inputs = Array.from({ length: 6 }, (_, i) => Buffer.alloc(8000, 65 + i).toString('ascii'));
function checkPlainRuns() {
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const held = inputs.map(text => render(text));
  global.gc?.();
  const delta = process.memoryUsage().heapUsed - before;
  for (const [i, blocks] of held.entries()) assert.deepEqual(blocks[0].props.children, [inputs[i]]);
  return delta;
}
if (global.gc) checkPlainRuns(); // Warm up separately from the reported sample.
const netHeapBytes = checkPlainRuns();
if (global.gc) console.log({ messages: inputs.length, chars: inputs[0].length, netHeapBytes });
console.log('Markdown text and link checks passed');
