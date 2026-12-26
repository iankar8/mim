// Static browser pages revalidate with a strong ETag: an unchanged body is a bodiless 304 with identical headers.
// Needs the generated relay/install-sh.mjs and relay/web-crypto-bundle.mjs (like test/chan-ws.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../relay/worker.js';
import WEB_APP_HTML from '../relay/web-app.mjs';
import APPROVE_HTML from '../relay/approve-page.mjs';
import WEB_CRYPTO_JS from '../relay/web-crypto-bundle.mjs';

const env = { DB: { prepare() { throw new Error('static pages must not touch the database'); } } };
const get = (path, headers = {}) => worker.fetch(new Request('https://relay.test' + path, { headers }), env, {});
const ROUTES = [
  ['/app', WEB_APP_HTML, 'no-cache'],
  ['/cloud', WEB_APP_HTML, 'no-cache'],
  ['/approve', APPROVE_HTML, 'no-cache'],
  ['/app/crypto.mjs', WEB_CRYPTO_JS, 'public, max-age=3600'],
];

for (const [path, source, cache] of ROUTES) {
  test(`${path}: strong ETag, If-None-Match answers 304 with no body and the same headers`, async () => {
    const first = await get(path);
    assert.equal(first.status, 200);
    assert.equal(await first.text(), source);
    assert.equal(first.headers.get('cache-control'), cache);
    const etag = first.headers.get('etag');
    assert.match(etag || '', /^"[0-9a-f]{32}"$/);
    assert.equal((await get(path)).headers.get('etag'), etag, 'stable across requests');

    for (const inm of [etag, 'W/' + etag, `"nope", ${etag}`, '*']) {
      const r = await get(path, { 'if-none-match': inm });
      assert.equal(r.status, 304, inm);
      assert.equal(r.body, null);
      assert.deepEqual([...r.headers], [...first.headers], 'security and cache headers identical on 304');
    }
    for (const inm of ['"nope"', etag.slice(0, -2) + '"', '']) {
      const r = await get(path, { 'if-none-match': inm });
      assert.equal(r.status, 200, inm);
      assert.equal(await r.text(), source);
    }
  });
}

test('pages with different bodies never share an ETag; /app and /cloud do', async () => {
  const tag = async (p) => (await get(p)).headers.get('etag');
  assert.equal(await tag('/app'), await tag('/cloud'));
  assert.notEqual(await tag('/app'), await tag('/approve'));
  assert.equal((await get('/approve', { 'if-none-match': await tag('/app') })).status, 200);
});
