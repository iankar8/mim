// Build app-ui/dist in both checkouts first. Install Playwright here with
// npm install --no-save --package-lock=false playwright && npx playwright install chromium
// Run node app-ui/bench/refresh.mjs <checkout-root> against each build.
// Optional CHROME points to a local Chromium executable. No real MIM account is used.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve, sep} from 'node:path';

const {chromium} = createRequire(import.meta.url)('playwright');
const dist = resolve(process.argv[2] || '.', 'app-ui/dist');
const browser = await chromium.launch({executablePath: process.env.CHROME});
try {
  console.log(JSON.stringify({version: browser.version()}));
  for (const [rows, events, rate, delay, trials] of [
    [10, 1, 1, 40, 2], [10, 100, 1, 100, 3], [150, 50, 1, 100, 3], [150, 50, 6, 310, 2],
  ]) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setCPUThrottlingRate', {rate});
    await session.send('Performance.enable');
    const taskMs = async () => {
      const {metrics} = await session.send('Performance.getMetrics');
      return metrics.find(m => m.name === 'TaskDuration').value * 1000;
    };
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const file = resolve(dist, '.' + url.pathname);
      if (url.host !== '127.0.0.1' || !file.startsWith(dist + sep) || !existsSync(file)) return route.abort();
      return route.fulfill({path: file});
    });
    await page.addInitScript(({rows, delay}) => {
      const messages = Array.from({length: rows}, (_, i) => ({
        id: 'm' + i, from: i % 2 ? '@sample/me' : '@sample/codex', to: i % 2 ? '@sample/codex' : '@sample/me',
        thread: 'codex', text: 'Message **test** ' + i + ' for activity typing and incoming updates.',
        at: Date.now() - (rows - i) * 120000, status: 'sent',
      }));
      const status = {handle: 'sample', agents: {codex: {state: 'up'}, claude: {state: 'up'}},
        asks: [], held: [], recent: [], friends: [], working: []};
      const replies = {'/api/status': status, '/api/threads/all': {messages}, '/api/task/list': {tasks: []}};
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const counters = () => ({requests: 0, bytes: 0, clocks: 0});
      let pending = 0, metrics = counters();
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.stream = this; }
        close() {}
      };
      const clock = Date.prototype.toLocaleTimeString;
      Date.prototype.toLocaleTimeString = function (...args) {
        metrics.clocks++;
        return clock.apply(this, args);
      };
      window.fetch = async path => {
        const body = JSON.stringify(replies[path] || {});
        if (path === '/api/status' || path === '/api/threads/all') {
          metrics.requests++;
          metrics.bytes += body.length;
        }
        pending++;
        await wait(delay);
        pending--;
        metrics.last = performance.now();
        return new Response(body);
      };
      window.ready = () => window.stream && !pending && document.querySelectorAll('.bub-body').length === rows;
      window.burst = async ({events, trial}) => {
        const input = document.querySelector('.act-comp input');
        input.focus();
        input.value = 'draft';
        input.dispatchEvent(new InputEvent('input', {bubbles: true}));
        await wait(10);
        metrics = counters();
        const start = performance.now();
        for (let i = 0; i < events; i++) {
          messages.at(-1).text = 'chat update ' + trial + ' row ' + i;
          window.stream.dispatchEvent(new Event('chat'));
        }
        while (performance.now() - start < 60000) {
          if (!pending && performance.now() - metrics.last > 100 && document.body.innerText.includes(messages.at(-1).text)) {
            if (input.value !== 'draft' || document.querySelector('.act-comp input') !== input) throw Error('draft lost');
            if (!window.ready()) throw Error('row count changed');
            return {...metrics, last: Math.round(metrics.last - start)};
          }
          await wait(15);
        }
        throw Error('latest snapshot did not appear');
      };
    }, {rows, delay});
    await page.goto('http://127.0.0.1/landscape.html');
    await page.waitForFunction(() => window.ready());
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.waitForTimeout(90);
    for (let trial = 0; trial < trials; trial++) {
      const start = await taskMs();
      const result = await page.evaluate(params => window.burst(params), {events, trial});
      console.log(JSON.stringify({rows, events, rate, delay, trial, ...result, taskMs: +(await taskMs() - start).toFixed(1)}));
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
