// Run node app-ui/bench/task-input.mjs with the activity-input benchmark dependencies.
// Use the real app and synthetic tasks. Hold replies until each optimistic state is checked.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build, stop } from 'esbuild';
import { chromium } from 'playwright';

const src = resolve(import.meta.dirname, '../src');
const bundle = await build({
  entryPoints: [src + '/landscape.tsx'],
  alias: {
    react: src + '/preact-shim.ts',
    'react-dom/client': src + '/preact-shim.ts',
    'lucide-react': src + '/components/lucide-slim.tsx',
    '@/components/kit/arcana-foundation.css': src + '/styles/arcana-slim.css',
    ...Object.fromEntries(['button', 'status-pill', 'digit-roller'].map(n =>
      ['@/components/kit/' + n, src + '/components/Button.tsx'])),
  },
  external: ['@fontsource-variable/*'], jsx: 'automatic', jsxImportSource: 'preact',
  minify: true, bundle: true, write: false, outdir: 'out',
  plugins: [{ name: 'countRows', setup(builder) {
    builder.onLoad({ filter: /TasksView\.tsx$/ }, ({ path }) => {
      const original = readFileSync(path, 'utf8');
      const contents = original.replace('const renderTask = (t: Task) => {', '$& window.rowsRendered++;');
      assert.notEqual(contents, original);
      return { contents, loader: 'tsx' };
    });
  } }],
});
stop();
const asset = ext => bundle.outputFiles.find(file => file.path.endsWith(ext)).text;
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' });
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().resourceType() === 'document'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' })
    : route.abort());
  await page.goto('http://localhost/landscape.html?tab=tasks');
  await page.evaluate(() => {
    window.rowsRendered = window.loads = 0;
    window.tasks = [];
    window.pending = [];
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.events = this; }
      close() {}
    };
    window.fetch = async (path, options) => {
      if (path === '/api/status') return Response.json({
        handle: 'sample', agents: { codex: { state: 'up' }, claude: { state: 'up' } }, friends: [], held: [], asks: [],
      });
      if (path === '/api/threads/all') return Response.json({ messages: [] });
      if (path === '/api/task/list') { window.loads++; return Response.json({ tasks: window.tasks }); }
      return new Promise((resolve, reject) => window.pending.push({ path, body: JSON.parse(options.body), resolve, reject }));
    };
  });
  await page.addStyleTag({ content: asset('.css').replace(/@import[^;]+;/g, '') });
  await page.addScriptTag({ content: asset('.js') });
  const draft = page.getByLabel('New task or to-do');
  const rows = page.locator('.tasks li');
  const tab = name => page.locator('.top-seg button').filter({ hasText: name }).click();
  const requests = () => page.evaluate(() => window.pending.map(({ path, body }) => [path, body]));
  async function reply(op, body, result, tasks) {
    await page.waitForFunction(() => window.pending.length > 0);
    assert.deepEqual(await requests(), [['/api/task/' + op, body]]);
    const before = await page.evaluate(([result, tasks]) => {
      if (tasks) window.tasks = tasks;
      const saved = window.loads;
      const request = window.pending.shift();
      if (result) request.resolve(Response.json(result));
      else request.reject(new TypeError('offline'));
      return saved;
    }, [result, tasks]);
    await page.waitForFunction(n => window.loads > n, before);
  }

  // A script can submit in the same turn as a starter or menu selection.
  const review = { from: 'codex', to_agent: 'codex', title: 'Review latest diff for edge cases' };
  const selectAndSubmit = button => {
    button.click();
    document.querySelector('form.task-add').requestSubmit();
  };
  await page.getByRole('button', { name: review.title }).evaluate(selectAndSubmit);
  assert.deepEqual(await requests(), [['/api/task/create', review]]);
  assert.equal(await page.getByLabel('Assign to').innerText(), 'For Codex');
  await page.getByLabel('Assign to').click();
  await page.getByRole('option', { name: 'For Claude' }).click();
  await reply('create', review, { ok: false, error: 'refused' });
  assert.equal(await draft.inputValue(), review.title);
  assert.equal(await page.getByLabel('Assign to').innerText(), 'For Claude');

  await page.locator('.task-add button[type=submit]').click();
  const next = { from: 'codex', to_agent: 'me', title: 'Follow up' };
  await draft.fill(next.title);
  await page.getByLabel('Assign to').click();
  await page.getByRole('option', { name: 'For you' }).evaluate(selectAndSubmit);
  assert.deepEqual(await requests(), [
    ['/api/task/create', { ...review, to_agent: 'claude' }],
    ['/api/task/create', next],
  ]);
  await draft.fill('Newer draft');
  const loads = await page.evaluate(() => {
    window.pending.shift().reject(new TypeError('offline'));
    return window.loads;
  });
  await page.waitForFunction(n => window.loads > n, loads);
  await reply('create', next, { ok: false, error: 'refused' });
  assert.equal(await draft.inputValue(), 'Newer draft');
  assert.equal(await page.getByLabel('Assign to').innerText(), 'For you');

  await page.getByText('Review latest diff for edge cases').click();
  assert.equal(await draft.inputValue(), 'Review latest diff for edge cases');
  assert.equal(await page.getByLabel('Assign to').innerText(), 'For Codex');
  await page.getByText("Sync today's priorities across agents").click();
  assert.equal(await page.getByLabel('Assign to').innerText(), 'For you');
  await page.getByLabel('Assign to').click();
  await page.getByRole('option', { name: 'For Claude' }).click();
  await draft.fill('  ');
  await draft.press('Enter');
  assert.deepEqual(await requests(), []);

  const create = { from: 'codex', to_agent: 'claude', title: 'Check ✨' };
  await draft.fill('  Check ✨  ');
  await draft.press('Enter');
  assert.equal(await draft.inputValue(), '');
  assert.equal(await rows.locator('strong').innerText(), create.title);
  assert.ok(await rows.getByLabel('Edit task').isDisabled());
  await reply('create', create, { ok: false, error: 'refused' });
  assert.equal(await draft.inputValue(), create.title);
  assert.equal(await rows.count(), 0);
  await page.locator('.task-add button[type=submit]').click();
  await draft.fill('Newer input');
  await reply('create', create, null);
  assert.equal(await draft.inputValue(), 'Newer input');
  assert.equal(await rows.count(), 0);

  const tasks = Array.from({ length: 8 }, (_, i) => ({
    id: 't' + i, title: i ? 'Next ' + i : 'Newer input', to_agent: 'claude', creator_agent: 'codex',
    state: 'open', created_at: 100 - i,
  }));
  await draft.press('Enter');
  await reply('create', { ...create, title: 'Newer input' }, { ok: true }, tasks);
  await page.waitForFunction(() => document.querySelectorAll('.tasks li').length === 8);
  await draft.focus();
  const before = await page.evaluate(() => window.rowsRendered);
  await draft.pressSequentially('keep');
  const renders = await page.evaluate(n => window.rowsRendered - n, before);
  await page.evaluate(() => {
    window.tasks[0].title = 'Remote change';
    window.events.dispatchEvent(new Event('tasks'));
  });
  await page.getByText('Remote change').waitFor();
  assert.ok(await draft.evaluate(el => document.activeElement === el && el.value === 'keep'));

  const first = rows.first();
  await first.getByLabel('Edit task').click();
  await first.getByLabel('Task title').fill('cancelled');
  await first.getByLabel('Task title').press('Escape');
  assert.equal(await first.locator('strong').innerText(), 'Remote change');
  await first.getByLabel('Edit task').click();
  await first.getByLabel('Task title').fill('renamed');
  await first.getByLabel('Task title').press('Enter');
  tasks[0].title = 'renamed';
  await reply('rename', { id: 't0', title: 'renamed' }, { ok: true }, tasks);
  await first.getByLabel('Delete task').click();
  await page.evaluate(() => {
    window.tasks[1].title = 'Reloaded during undo';
    window.events.dispatchEvent(new Event('tasks'));
  });
  await page.getByText('Reloaded during undo').waitFor();
  assert.equal(await rows.count(), 7);
  await page.getByRole('button', { name: 'Undo' }).click();
  assert.equal(await first.locator('strong').innerText(), 'renamed');
  assert.equal(await draft.inputValue(), 'keep');

  await draft.press('Enter');
  await tab('Activity');
  await tab('Tasks');
  await draft.waitFor();
  await reply('create', { ...create, title: 'keep' }, null);
  assert.equal(await draft.inputValue(), '');
  await first.getByLabel('Delete task').click();
  assert.equal(await rows.count(), 7);
  assert.equal(await page.locator('.toast-act').innerText(), 'Undo');
  await tab('Activity');
  await draft.waitFor({ state: 'detached' });
  await reply('delete', { id: 't0' }, { ok: true }, tasks.slice(1));
  assert.deepEqual(await requests(), []);
  assert.deepEqual(errors, []);
  console.log({ rows: 8, edits: 4, renders });
  assert.equal(renders, 0);
} finally {
  await browser.close();
}
