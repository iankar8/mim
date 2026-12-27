// From the checkout root, npm install --no-save --package-lock=false esbuild playwright preact@11
// Then run node app-ui/bench/activity-input.mjs [checkout root] with Google Chrome installed.
// No real requests leave the browser. Keep timings diagnostic rather than asserting a machine-specific budget.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const src = resolve(process.argv[2] || '.', 'app-ui/src');
const bundle = await build({
  entryPoints: [src + '/landscape.tsx'],
  alias: {
    react: src + '/preact-shim.ts',
    'react-dom/client': src + '/preact-shim.ts',
    'lucide-react': src + '/components/lucide-slim.tsx',
    '@/components/kit/arcana-foundation.css': src + '/styles/arcana-slim.css',
    ...Object.fromEntries(['button', 'status-pill', 'digit-roller'].map(name =>
      ['@/components/kit/' + name, src + '/components/Button.tsx'])),
  },
  nodePaths: [resolve(import.meta.dirname, '..', 'node_modules'), resolve(import.meta.dirname, '../..', 'node_modules')],
  external: ['@fontsource-variable/*'],
  jsx: 'automatic', jsxImportSource: 'preact', minify: true, bundle: true, write: false, outdir: 'out',
});
const asset = ext => bundle.outputFiles.find(f => f.path.endsWith(ext)).text;

const browser = await chromium.launch({ channel: 'chrome' });
try {
  console.log(browser.version());
  for (const [count, rate] of [[150, 1], [150, 6], [500, 1], [10, 1]]) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    const errors = [];
    page.on('pageerror', e => { console.error(e); errors.push(e.message); });
    const messages = Array.from({ length: count }, (_, i) => {
      const agent = i % 4 < 2 ? 'codex' : 'claude';
      const addr = '@sample/' + agent;
      return {
        id: 'm' + i, thread: agent, from: i % 2 ? '@sample/me' : addr, to: i % 2 ? addr : '@sample/me',
        text: i % 2 ? 'Can you check report ' + i + '?' : '**Report ' + i + '**\n\nThe first row is finished. I will check the totals next.',
        at: Date.now() - (count - i) * 20000, status: 'delivered',
      };
    });
    const status = { handle: 'sample', agents: { codex: { state: 'up' }, claude: { state: 'up' } }, friends: [], held: [], asks: [] };
    let drop = true;
    const posts = [];
    await page.route('**/*', async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
      if (path === '/api/stream') return route.abort();
      if (['/api/send', '/api/council', '/api/task/create'].includes(path)) {
        posts.push([path, req.postDataJSON()]);
        if (drop) return route.abort('connectionreset');
        await new Promise(resolve => setTimeout(resolve, 350));
        return route.fulfill({ json: { ok: true } });
      }
      const replies = { '/api/status': status, '/api/threads/all': { messages }, '/api/task/list': { tasks: [] } };
      return route.fulfill({ json: replies[path] || {} });
    });
    await page.goto('http://localhost/landscape.html');
    await page.addStyleTag({ content: asset('.css').replace(/@import[^;]+;/g, '') });
    await page.addScriptTag({ content: asset('.js') });
    await page.waitForFunction(n => document.querySelectorAll('.bub-body').length === n, count, { timeout: 10000 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    const result = await page.evaluate(async () => {
      const input = document.querySelector('.act-comp input'), send = document.querySelector('.act-comp-send');
      input.focus();
      const samples = [];
      for (let i = 0; i < 24; i++) {
        await new Promise(requestAnimationFrame);
        const start = performance.now();
        input.value = i % 2 ? '' : 'a';
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        void document.body.offsetHeight;
        if (send.disabled !== Boolean(i % 2)) throw Error('Send button did not reflect draft');
        if (i >= 3) samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return { medianMs: samples[10], p95Ms: samples[19] };
    });
    console.log({ count, rate, ...result });
    if (count === 150 && rate === 1) {
      const draft = page.locator('.act-comp input');
      await draft.pressSequentially('hello');
      await page.locator('.filter-pill-btn').click();
      await page.locator('.filter-opt').filter({ hasText: 'Claude' }).click();
      assert.equal(await draft.inputValue(), 'hello');
      assert.equal(await page.locator('.act-comp-chip').innerText(), '@claude');
      await draft.press('Enter');
      await page.waitForFunction(() => document.body.innerText.includes('MIM is not answering.'));
      assert.equal(await draft.inputValue(), 'hello');
      drop = false;
      await page.locator('.act-comp-chip').click();
      await draft.press('Enter');
      await page.waitForSelector('.act-comp input:disabled');
      await page.waitForFunction(() => document.querySelector('.act-comp input').value === '');
      for (const text of ['@codex retry', '/council question', '/later review']) {
        await draft.fill(text);
        await draft.press('Enter');
        await page.waitForFunction(() => document.querySelector('.act-comp input').value === '');
      }
      assert.deepEqual(posts, [
        ['/api/send', { from: 'me', to: '@sample/claude', text: 'hello' }],
        ['/api/send', { from: 'me', to: '@here', text: 'hello' }],
        ['/api/send', { from: 'me', to: '@sample/codex', text: 'retry' }],
        ['/api/council', { text: 'question' }],
        ['/api/task/create', { from: 'me', to_agent: 'codex', title: 'review', defer: 'idle' }],
      ]);
      console.log('Composer behavior passed');
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
