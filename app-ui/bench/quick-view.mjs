// Build app-ui/dist for each checkout. Install Playwright and Chromium as in refresh.mjs.
// node app-ui/bench/quick-view.mjs <checkout-root> [--verify]
// Use --verify on the fixed build to exercise dropped reads and approval behavior.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve, sep} from 'node:path';

const {chromium} = createRequire(import.meta.url)('playwright');
const dist = resolve(process.argv[2] || '.', 'app-ui/dist');
const verify = process.argv.includes('--verify');
const browser = await chromium.launch({executablePath: process.env.CHROME});
try {
  const page = await browser.newPage({viewport: {width: 420, height: 112}});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, '.' + url.pathname);
    if (url.host !== '127.0.0.1' || !file.startsWith(dist + sep) || !existsSync(file)) return route.abort();
    return route.fulfill({path: file});
  });
  await page.addInitScript(() => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async fn => {
      const start = performance.now();
      while (!fn()) {
        if (performance.now() - start > 15000) throw Error('Quick view did not settle');
        await wait(10);
      }
    };
    const outgoing = id => ({id, kind: 'outgoing', to: id});
    const seen = id => document.querySelector('.pill strong')?.textContent === 'Send to @' + id;
    const state = {held: [outgoing('start')], working: [], connected: true};
    const writes = [];
    let reads = 0, active = 0, bytes = 0, peak = 0, delay = 0;
    let drop = false, reject = false, stall = false, resume, rejectDecision;
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        if (url !== '/api/stream?t=sample') throw Error('stream token');
        window.stream = this;
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      close() {}
    };
    const fire = type => window.stream.dispatchEvent(new Event(type));
    const interval = window.setInterval;
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 20000) { window.poll = fn; return 0; }
      return interval(fn, ms, ...args);
    };
    window.fetch = async (url, opts) => {
      if (opts.headers['x-aim-token'] !== 'sample') throw Error('request token');
      if (url === '/api/decide' && opts.method === 'POST') {
        writes.push(JSON.parse(opts.body));
        if (reject) {
          await new Promise(done => { rejectDecision = done; });
          return new Response('{}', {status: 503});
        }
        return new Response('{}');
      }
      if (url !== '/api/tray' || opts.method !== 'GET') throw Error('unexpected request');
      const body = JSON.stringify(state);
      reads++;
      peak = Math.max(peak, ++active);
      try {
        if (drop) { drop = false; throw Error('connection lost'); }
        if (stall) { stall = false; await new Promise(done => { resume = done; }); }
        await wait(delay);
        bytes += body.length;
        return new Response(body);
      } finally { active--; }
    };
    window.ready = () => seen('start') && !active && window.poll && reads === 1;
    window.runBurst = async ({count, events, lag, kind, trial}) => {
      delay = lag;
      reads = bytes = peak = 0;
      state.held = Array.from({length: count}, (_, i) => outgoing('pending' + i));
      const start = performance.now();
      for (let i = 0; i < events; i++) {
        state.held[0] = outgoing('r' + trial + '-' + i);
        fire(kind === 'mixed' ? (i % 2 ? 'held' : 'status') : kind);
      }
      await until(() => !active && seen(state.held[0].id));
      return {reads, bytes, peak, elapsed: Math.round(performance.now() - start), writes: writes.length};
    };
    window.verifyActions = async () => {
      const show = id => { state.held = [outgoing(id)]; fire('held'); };
      delay = 10;
      stall = true;
      show('old');
      await until(() => resume);
      state.held = [outgoing('new')];
      window.poll();
      await until(() => seen('new'));
      resume();
      await until(() => !active);
      if (!seen('new')) throw Error('late read overwrote the newer tray');
      const n = reads;
      drop = true;
      show('retry');
      await until(() => seen('retry'));
      if (reads !== n + 2) throw Error('dropped request was not retried once');
      fire('error');
      state.held = [outgoing('target'), {id: 'next', kind: 'incoming', from: 'sender', to: 'codex'}];
      fire('open');
      await until(() => seen('target'));
      const click = text => [...document.querySelectorAll('.act button')].find(b => b.innerText.trim() === text).click();
      reject = true;
      click('Send');
      await until(() => rejectDecision && document.querySelector('.pill strong')?.textContent === '@sender');
      rejectDecision();
      await until(() => writes.length === 1 && seen('target'));
      reject = false;
      click('Send');
      await until(() => document.querySelector('.pill strong')?.textContent === '@sender');
      fire('status');
      await until(() => reads >= n + 4 && !active);
      click('Decline');
      await until(() => document.querySelector('.pill .pe'));
      const before = reads;
      fire('held');
      await until(() => reads > before && !active);
      if (!document.querySelector('.pill .pe')) throw Error('completed decisions reappeared');
      return writes;
    };
  });
  await page.goto('http://127.0.0.1/landscape.html?view=pill#t=sample');
  await page.waitForFunction(() => Boolean(window.ready?.()));
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  const taskMs = async () => (await session.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value * 1000;
  let trial = 0;
  for (const [count, events, lag, kind, rate] of [
    [1, 1, 40, 'status', 1], [10, 50, 50, 'held', 1], [1000, 50, 310, 'mixed', 6],
  ]) {
    await session.send('Emulation.setCPUThrottlingRate', {rate});
    for (let i = 0; i < 3; i++) {
      const config = {count, events, lag, kind, rate, trial: ++trial};
      const start = await taskMs();
      const result = await page.evaluate(config => window.runBurst(config), config);
      console.log(JSON.stringify({...config, ...result, taskMs: +(await taskMs() - start).toFixed(1)}));
      assert.equal(result.writes, 0);
      if (verify) assert.equal(result.reads, 1);
    }
  }
  if (verify) {
    await session.send('Emulation.setCPUThrottlingRate', {rate: 1});
    assert.deepEqual(await page.evaluate(() => window.verifyActions()), [
      {id: 'target', verdict: 'approve'}, {id: 'target', verdict: 'approve'}, {id: 'next', verdict: 'decline'},
    ]);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
