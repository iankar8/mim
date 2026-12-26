import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import html from '../relay/web-app.mjs';

// Optional browser check. Run with Playwright installed and a Chromium executable.
test('the web status halo expands and fades without restyling the page every frame', async t => {
  const require = createRequire(import.meta.url);
  try { require.resolve('playwright'); } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('Install Playwright and Chromium to run the web rendering check');
  }
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());

  for (const [theme, width, reducedMotion] of [['dark', 1280, 'no-preference'], ['light', 390, 'reduce']]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion });
    // Mount the actual styles and markup without starting the account or polling code.
    await page.setContent(html.split('<script type="module">')[0]);
    await page.evaluate(theme => {
      document.documentElement.dataset.theme = theme;
      document.querySelector('#authView').hidden = true;
      document.querySelector('#appView').hidden = false;
    }, theme);
    await page.waitForSelector('.dot.pulse');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const styles = async () => (await cdp.send('Performance.getMetrics')).metrics
      .find(m => m.name === 'RecalcStyleCount').value;
    const clock = () => page.evaluate(() => document.getAnimations().find(a => a.animationName === 'pulse').currentTime);
    await wait(250);
    const start = await clock(), before = await styles();
    await wait(800);
    const recalcs = await styles() - before;
    assert.ok(await clock() > start + 500, 'the animation must still be advancing');
    assert.ok(recalcs < 10, `expected occasional style updates, got ${recalcs} in 800 ms`);

    const phases = await page.evaluate(async () => {
      const dot = document.querySelector('.dot.pulse');
      const pulse = document.getAnimations().find(a => a.animationName === 'pulse');
      pulse.pause();
      await pulse.ready;
      return [0, .35, .7, .99].map(phase => {
        pulse.currentTime = 2200 * phase;
        const halo = getComputedStyle(dot, '::before');
        return {
          duration: pulse.effect.getTiming().duration, dot: dot.getBoundingClientRect().width,
          diameter: parseFloat(halo.width) * new DOMMatrix(halo.transform).a,
          opacity: Number(halo.opacity), hit: halo.pointerEvents,
        };
      });
    });
    assert.ok(phases.every(p => p.duration === 2200 && p.dot === 7 && p.hit === 'none'));
    const [startHalo, middle, end, rest] = phases;
    assert.ok(Math.abs(startHalo.diameter - 7) < .01 && startHalo.opacity === .6);
    assert.ok(middle.diameter > 7 && middle.diameter < 21 && middle.opacity > 0 && middle.opacity < .6);
    assert.ok(end.diameter === 21 && end.opacity === 0 && rest.opacity === 0);
    await page.close();
  }
});
