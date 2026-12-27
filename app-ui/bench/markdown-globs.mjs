// Run node app-ui/bench/markdown-globs.mjs with the activity-input bench's esbuild and Preact.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { stop, transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const read = name => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const clicks = [];
let searches = 0;
const widerSearches = { '**': 0, '***': 0 };
function load(source, stubs = {}) {
  const { code } = transformSync(source, {
    loader: 'tsx', jsx: 'automatic', jsxImportSource: 'preact', format: 'cjs',
  });
  const mod = {};
  new Function('module', 'require', 'count', code)(
    mod, name => stubs[name] ?? require(name), marker => {
      if (marker === '*') searches++;
      else widerSearches[marker]++;
    },
  );
  return mod.exports;
}

// Count actual searches instead of depending on machine speed.
const source = read('components/MarkdownText.tsx');
const metered = source.replace(/function findClosingDelimiter[^{]+\{/, '$& count(marker);');
assert.notEqual(metered, source);
const { MarkdownText } = load(metered, {
  react: load(read('preact-shim.ts')),
  'lucide-react': {},
  '../sounds': { openExternalUrl: url => clicks.push(url) },
});
stop();

function markup(node) {
  if (Array.isArray(node)) return node.map(markup).join('');
  if (typeof node === 'string') return node;
  const { type, props } = node;
  props.onClick?.();
  const inner = markup(props.children);
  return typeof type === 'string' ? '<' + type + '>' + inner + '</' + type + '>' : inner;
}

function check(text, expected, urls = [], allowLinks = true) {
  searches = clicks.length = 0;
  widerSearches['**'] = widerSearches['***'] = 0;
  const body = new MarkdownText({}).render({ text, allowLinks });
  assert.equal(markup(body.type(body.props)), '<p>' + expected + '</p>');
  assert.deepEqual(clicks, urls);
}

test('glob lists need no repeated closing search after emphasis or code', () => {
  const patterns = '*.ts *.txt *.py '.repeat(32);
  check('*Include* ' + patterns, '<em>Include</em> ' + patterns);
  assert.ok(searches > 0 && searches <= 2, 'single-star searches: ' + searches);
  check('`a*` ' + patterns, '<code>a*</code> ' + patterns);
  assert.ok(searches <= 1, 'single-star searches: ' + searches);
  check('*.txt `x*` *.js\r\n*😀*', '*.txt <code>x*</code> *.js\n<em>😀</em>');
});

test('backticks inside links can change which closing star is visible', () => {
  const url = 'https://example.test/`q';
  const input = '*.py [go](' + url + ') *ok* `';
  check(input, '*.py <button>go</button> <em>ok</em> `', [url]);
  check(input, '*.py go (<span>' + url + '</span>) <em>ok</em> `', [], false);
  check('*.py [x](bad:`) *ok* `', '*.py [x](bad:`) <em>ok</em> `');
  check('*.py [x`](https://example.test) *ok* `', '*.py <button>x`</button> <em>ok</em> `', ['https://example.test']);
});

test('keep literal backslashes, adjacent stars and malformed code intact', () => {
  check('\\*é\\* **b** ***c***', '\\<em>é\\</em> <strong>b</strong> <strong><em>c</em></strong>');
  check('*.py `` *.js `unterminated', '*.py `<code> *.js </code>unterminated');
  check('*.py [bad](https://example.test/ `*.txt`', '*.py [bad](<button>https://example.test/</button> <code>*.txt</code>', ['https://example.test/']);
});

test('directory and extension patterns retain the shorter marker fallback', () => {
  check('**/*.ts **/*.tsx '.repeat(16), '*<em>/</em>.ts *<em>/</em>.tsx '.repeat(16));
  assert.equal(widerSearches['**'], 1);
  const dirs = '**/generated/ **/dist/ '.repeat(16);
  check(dirs, dirs);
  assert.equal(widerSearches['**'], 1);
  assert.equal(searches, 1);
});

test('a failed triple can still open a double at the same position', () => {
  check('***file ***file '.repeat(16), '<strong>*file *</strong>file '.repeat(16));
  assert.equal(widerSearches['***'], 1);
  assert.equal(widerSearches['**'], 16);
});

test('wider markers reset at line breaks and respect backticks hidden by links', () => {
  check('***/tmp/ **/src/\n***yes*** **ok**', '***/tmp/ **/src/\n<strong><em>yes</em></strong> <strong>ok</strong>');
  const url = 'https://example.test/`q';
  check('**/src/ [go](' + url + ') **b** `', '**/src/ <button>go</button> <strong>b</strong> `', [url]);
  check('***/src/ [go](' + url + ') ***b*** `', '***/src/ <button>go</button> <strong><em>b</em></strong> `', [url]);
});
