// Build app-ui in both checkouts. Install Playwright and Chromium as in refresh.mjs.
// node app-ui/bench/support.mjs <checkout-root> [--verify]
// --verify checks recovery and sends against local scripted responses only.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve, sep} from 'node:path';

const {chromium} = createRequire(import.meta.url)('playwright');
const dist = resolve(process.argv[2] || '.', 'app-ui/dist');
const verify = process.argv.includes('--verify');
const browser = await chromium.launch({executablePath: process.env.CHROME});
try {
  for (const owner of [false, true]) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const file = resolve(dist, '.' + url.pathname);
      if (url.host !== '127.0.0.1' || !file.startsWith(dist + sep) || !existsSync(file)) return route.abort();
      return route.fulfill({path: file});
    });
    await page.addInitScript(owner => {
      const support = {handle: 'fixture', is_support: owner};
      const status = {handle: owner ? 'fixture' : 'tester', support, agents: {}, held: [], asks: [],
        recent: [], friends: [], working: []};
      const messages = Array.from({length: 200}, (_, i) => ({
        id: 'm' + i, from: owner && i % 2 ? '@second/me' : '@tester/me',
        to: '@fixture/me', text: 'Synthetic message ' + i, at: Date.now() - (200 - i) * 120000,
      }));
      const replies = {'/api/status': status, '/api/threads/all': {messages: []}, '/api/task/list': {tasks: []}};
      const f = window.fixture = {reads: 0, bytes: 0, writes: [], delay: 0, active: 0, peak: 0};
      const interval = window.setInterval, clear = window.clearInterval;
      window.setInterval = (fn, ms, ...args) => {
        if (ms !== 30000) return interval(fn, ms, ...args);
        f.poll = fn;
        return -1;
      };
      window.clearInterval = id => { if (id === -1) f.poll = null; else clear(id); };
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          f.stream = this;
          queueMicrotask(() => this.dispatchEvent(new Event('open')));
        }
        close() { this.closed = true; }
      };
      f.fire = type => f.stream.dispatchEvent(new Event(type));
      f.update = text => { messages.at(-1).text = text; f.fire('chat'); };
      window.fetch = async (path, opts) => {
        if (path === '/api/support/send') {
          f.writes.push(JSON.parse(opts.body));
          if (f.reject) return new Response('{"error":"fixture failure"}', {status: 503});
          messages.at(-1).text = 'sent ' + f.writes.length;
          return new Response('{"ok":true}');
        }
        if (path !== '/api/support') return new Response(JSON.stringify(replies[path] ?? {}));
        const body = JSON.stringify({...support, messages, context_preview: {version: 'sample', recent: []}});
        f.reads++;
        f.peak = Math.max(f.peak, ++f.active);
        try {
          if (f.drop) { f.drop = false; throw Error('dropped'); }
          if (f.stall) {
            f.stall = false;
            f.signal = opts.signal;
            await new Promise(done => { f.resume = done; });
          }
          if (f.delay) await new Promise(done => setTimeout(done, f.delay));
          f.bytes += body.length;
          return new Response(body);
        } finally { f.active--; }
      };
    }, owner);
    await page.goto('http://127.0.0.1/landscape.html?tab=settings#t=sample');
    await page.getByRole('tab', {name: owner ? 'Support inbox' : 'Message Fixture'}).click();
    const shown = text => page.waitForFunction(text =>
      document.querySelector('.support-thread .ex:last-child .bub')?.textContent === text && !fixture.active, text);
    await shown('Synthetic message 199');
    const input = page.locator('.support-compose textarea');
    const check = page.locator('.support-ctx input');
    const send = page.locator('.support-compose button[type=submit]');
    await input.fill('draft');
    if (owner) {
      await page.getByRole('button', {name: 'Reply to'}).click();
      await page.getByRole('option', {name: '@tester'}).click();
    } else {
      await check.check();
      await page.getByRole('button', {name: 'What is sent?'}).click();
    }
    const session = await page.context().newCDPSession(page);
    for (const [events, delay, rate] of [[1, 10, 1], [50, 30, 1], [50, 310, 6]]) {
      await session.send('Emulation.setCPUThrottlingRate', {rate});
      const start = await page.evaluate(({events, delay}) => {
        Object.assign(fixture, {reads: 0, bytes: 0, peak: 0, delay});
        const start = performance.now();
        for (let i = 1; i <= events; i++) fixture.update('burst ' + delay + ' row ' + i);
        return start;
      }, {events, delay});
      await shown('burst ' + delay + ' row ' + events);
      const result = await page.evaluate(start => ({
        reads: fixture.reads, bytes: fixture.bytes, peak: fixture.peak, writes: fixture.writes.length,
        elapsed: Math.round(performance.now() - start),
      }), start);
      console.log(JSON.stringify({owner, events, rate, delay, ...result}));
      if (verify) assert.equal(result.reads, 1);
      assert.equal(result.writes, 0);
      assert.equal(await input.inputValue(), 'draft');
      assert.equal(await page.locator('.support-thread .bub').count(), 200);
      if (!owner) {
        assert.ok(await check.isChecked());
        assert.match(await page.locator('.support-preview').innerText(), /sample/);
      }
    }
    if (verify) {
      await session.send('Emulation.setCPUThrottlingRate', {rate: 1});
      await page.evaluate(() => {
        Object.assign(fixture, {delay: 0, reads: 0, drop: true});
        fixture.update('retry');
      });
      await shown('retry');
      assert.equal(await page.evaluate(() => fixture.reads), 2);
      await page.evaluate(() => { fixture.fire('error'); fixture.fire('open'); });
      await page.waitForFunction(() => fixture.reads === 3 && !fixture.active);
      await page.evaluate(() => { fixture.reject = true; });
      await send.click();
      await page.getByText('fixture failure', {exact: true}).waitFor();
      assert.equal(await input.inputValue(), 'draft');
      if (!owner) assert.ok(await check.isChecked());
      await page.evaluate(() => { fixture.reject = false; fixture.stall = true; fixture.poll(); });
      await page.waitForFunction(() => fixture.resume !== undefined);
      await send.click();
      // The POST starts an immediate read even while the earlier 30s poll hangs.
      await page.waitForFunction(() => fixture.signal.aborted && fixture.reads === 5, undefined, {timeout: 5000});
      await page.evaluate(() => fixture.resume());
      await shown('sent 2');
      assert.equal(await input.inputValue(), '');
      if (!owner) assert.equal(await check.isChecked(), false);
      const first = {text: 'draft', include_context: !owner, ...(owner ? {to: 'tester'} : {})};
      assert.deepEqual(await page.evaluate(() => fixture.writes), [first, first]);
      if (!owner) {
        await input.fill('plain');
        await send.click();
        await shown('sent 3');
        assert.deepEqual(await page.evaluate(() => fixture.writes.at(-1)), {text: 'plain', include_context: false});
      }
      await page.evaluate(() => { fixture.resume = null; fixture.stall = true; fixture.update('unmounted'); });
      await page.waitForFunction(() => Boolean(fixture.resume));
      await page.getByRole('tab', {name: 'Agents'}).click();
      await page.waitForFunction(() => fixture.signal.aborted && fixture.stream.closed && !fixture.poll);
      await page.evaluate(() => fixture.resume());
      await page.waitForFunction(() => !fixture.active);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
