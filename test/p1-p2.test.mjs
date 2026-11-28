// Tests for P1 signed one-time in-app announcements and P2 browser Cloud Front Door (/app + /app/crypto.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Miniflare, convertV4MiniflareOptions as conv } from 'miniflare';
import * as C from '../relay/crypto.mjs';
import * as A from '../client/aim.mjs';
import {
  verifyManifest,
  stageUpdate,
  processAnnouncement,
  dismissAnnouncement,
  getActiveAnnouncement,
} from '../home/update.mjs';
import { tools as localTools } from '../home/tools.mjs';
import { wrap as wrapWake } from '../home/adapters.mjs';

test('signed release announcements fire once, survive already-current builds, and stay dismissed', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aimann-'));
  try {
    const appDir = path.join(root, 'app');
    const dataDir = path.join(root, 'data');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const ann = {
      id: 'cloud-launch-2026',
      title: 'AIM Cloud is live',
      body: 'Connect Claude Duet, Instinct, or Muse from any browser — no Mac required.',
      url: 'https://aim2-relay-stage.ian-208.workers.dev/app',
    };
    const manifest = JSON.parse(
      execFileSync('node', [
        'scripts/sign-manifest.mjs',
        '202611271618',
        createHash('sha256').update('dummy').digest('hex'),
        'cloud launch',
        JSON.stringify(ann),
      ]).toString()
    );
    assert.equal(verifyManifest(manifest), true);
    // Tampering with announcement invalidates Ed25519 signature.
    assert.equal(verifyManifest({ ...manifest, announcement: { ...ann, url: 'https://evil.example' } }), false);

    // Even when already on current version, stageUpdate returns the verified announcement.
    const r = await stageUpdate({
      relay: 'https://relay.test',
      appDir,
      currentVersion: '202611271618',
      fetchImpl: async () => new Response(JSON.stringify(manifest), { status: 200 }),
    });
    assert.equal(r.current, true);
    assert.deepEqual(r.announcement, ann);

    const notifs = [];
    const p1 = processAnnouncement({
      announcement: r.announcement,
      dataDir,
      notify: (id, title, body) => notifs.push({ id, title, body }),
    });
    assert.equal(p1.fired, true);
    assert.equal(notifs.length, 1);
    assert.equal(notifs[0].title, 'AIM Cloud is live');
    assert.equal(getActiveAnnouncement({ dataDir })?.id, 'cloud-launch-2026');

    // Second check with same announcement ID never re-notifies.
    const p2 = processAnnouncement({
      announcement: r.announcement,
      dataDir,
      notify: (id, title, body) => notifs.push({ id, title, body }),
    });
    assert.equal(p2.fired, false);
    assert.equal(notifs.length, 1);

    // Dismissing clears active banner and blocks future reappearances.
    dismissAnnouncement({ id: 'cloud-launch-2026', dataDir });
    assert.equal(getActiveAnnouncement({ dataDir }), null);
    const p3 = processAnnouncement({
      announcement: r.announcement,
      dataDir,
      notify: (id, title, body) => notifs.push({ id, title, body }),
    });
    assert.equal(p3.fired, false);
    assert.equal(p3.active, null);
    assert.equal(notifs.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('relay/crypto.mjs newIdentity + certify are wire-compatible with libsodium client/aim.mjs', async () => {
  await A.ready;
  const id = C.newIdentity();
  const dev = C.newDevice();
  const cert = C.certify(id, {
    handle: 'winuser',
    home_id: 'h_web1234567890ab',
    sign_key: dev.sign_pub,
    box_key: dev.box_pub,
    agents: ['web', 'duet'],
  });
  assert.equal(A.checkCert(id.pub, 'winuser', cert), true, 'libsodium must verify browser-signed cert');
  assert.equal(C.checkCert(id.pub, 'winuser', cert), true);
});

test('Cloud Front Door (/app & /app/crypto.mjs) serves cleanly and completes full browser-only E2E signup -> cloud agent -> encrypted send -> reply', async () => {
  const mf = new Miniflare(conv({
    r2Buckets: ['BLOBS'],
    modules: true,
    scriptPath: new URL('../relay/dist.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-09-01',
    d1Databases: ['DB'],
    durableObjects: { WAKE: 'Wake' },
    bindings: { TEST_SIGNIN: '1', TEST_OPEN_ALL: '1', SIGNUP_PER_HOUR: '1000', WAKE_KEY_SECRET: Buffer.alloc(32, 11).toString('base64') },
  }));
  try {
    const db = await mf.getD1Database('DB');
    for (const st of (await readFile(new URL('../relay/schema.sql', import.meta.url), 'utf8')).split(';').map(x => x.trim()).filter(Boolean)) {
      await db.prepare(st).run();
    }
    const f = (u, o) => mf.dispatchFetch(u, o);
    const relay = 'http://relay';

    // 1. Both /app and /app/crypto.mjs serve cleanly with proper headers.
    const appRes = await f(relay + '/app');
    assert.equal(appRes.status, 200);
    assert.match(appRes.headers.get('content-type') || '', /text\/html/);
    assert.match(await appRes.text(), /MIM Cloud/);

    const cryptoRes = await f(relay + '/app/crypto.mjs');
    assert.equal(cryptoRes.status, 200);
    assert.match(cryptoRes.headers.get('content-type') || '', /text\/javascript/);
    const cryptoJs = await cryptoRes.text();
    assert.ok(cryptoJs.includes('newIdentity') && cryptoJs.includes('certify'));

    // 2. Simulate full browser-only Windows user flow (zero Mac, zero libsodium):
    const identity = C.newIdentity();
    const signup = await (await f(relay + '/v2/signup', {
      method: 'POST',
      body: JSON.stringify({ handle: 'win_builder', identity_key: identity.pub }),
    })).json();
    assert.ok(signup.account_token);

    // Pair browser Web Home client-side.
    const webDev = C.newDevice();
    const pr = await (await f(relay + '/v2/pair/request', {
      method: 'POST',
      body: JSON.stringify({ handle: 'win_builder', sign_key: webDev.sign_pub, box_key: webDev.box_pub, agents: ['web'] }),
    })).json();
    const webCert = C.certify(identity, { handle: 'win_builder', home_id: pr.home_id, sign_key: webDev.sign_pub, box_key: webDev.box_pub, agents: ['web'] });
    await f(relay + '/v2/pair/approve', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + signup.account_token },
      body: JSON.stringify({ code: pr.code, cert: webCert }),
    });
    const claimed = await (await f(relay + '/v2/pair/claim', {
      method: 'POST',
      body: JSON.stringify({ code: pr.code, home_id: pr.home_id }),
    })).json();

    // Provision Claude Duet cloud home certified by browser identity.
    const c1 = await (await f(relay + '/v2/cloud/create', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + signup.account_token },
      body: JSON.stringify({ agent: 'duet' }),
    })).json();
    const duetCert = C.certify(identity, { handle: 'win_builder', home_id: c1.home_id, sign_key: c1.sign_key, box_key: c1.box_key, agents: ['duet'] });
    const c2 = await (await f(relay + '/v2/cloud/activate', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + signup.account_token },
      body: JSON.stringify({ setup_id: c1.setup_id, code: c1.code, cert: duetCert }),
    })).json();
    assert.equal(c2.ok, true);

    // Browser seals & sends encrypted message to @duet.
    const idDoc = await (await f(relay + '/v2/identity/win_builder')).json();
    const duetHome = idDoc.homes.find((h) => h.cert.payload.agents.includes('duet'));
    assert.ok(duetHome && C.checkCert(identity.pub, 'win_builder', duetHome.cert));
    const mid = 'm_web0000000000001';
    const env = C.seal(webDev, { handle: 'win_builder', agent: 'me', home: claimed.home_id }, { handle: 'win_builder', agent: 'duet' }, duetHome.cert.payload.box_key, { text: 'Hello from Windows browser!' });
    const sendRes = await f(relay + '/v2/send', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + claimed.home_token },
      body: JSON.stringify({ id: mid, to_handle: 'win_builder', to_agent: 'duet', copies: [{ to_home: duetHome.home_id, envelope: env }] }),
    });
    assert.equal(sendRes.status, 200);

    // Duet receives & replies via cloud REST endpoint -> browser decrypts reply!
    const duetInbox = await (await f(c2.rest_url + '/inbox')).json();
    assert.equal(duetInbox.waiting.length, 1);
    assert.match(duetInbox.waiting[0].text, /Hello from Windows browser!/);
    const duetReply = await (await f(c2.rest_url + '/reply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: mid, text: 'Loud and clear from Claude Duet!' }),
    })).json();
    assert.equal(duetReply.ok, true);

    const webInbox = await (await f(relay + '/v2/inbox', {
      headers: { authorization: 'Bearer ' + claimed.home_token },
    })).json();
    const decrypted = webInbox.messages
      .map((m) => C.open(webDev, m.envelope, duetHome.cert.payload.sign_key))
      .find((p) => p.body?.in_reply_to === mid);
    assert.equal(decrypted?.body?.text, 'Loud and clear from Claude Duet!');

    // 3. Verify aim_react + Instinct-style emoji etiquette over Cloud MCP + REST + local tools/adapters:
    assert.ok(localTools.some((t) => t.name === 'aim_react'), 'local tools must expose aim_react');
    const wrappedOwn = wrapWake({ own: true, from: { handle: 'win_builder', agent: 'me' }, text: '@here roll call' });
    assert.match(wrappedOwn, /Emoji etiquette.*👍/s);

    const mcpInit = await (await f(c2.mcp_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })).json();
    assert.match(mcpInit.result?.instructions || '', /aim_react.*👀.*👍/s);

    const mcpTools = await (await f(c2.mcp_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })).json();
    assert.ok((mcpTools.result?.tools || []).some((t) => t.name === 'aim_react'), 'Cloud MCP must expose aim_react');

    // Send a second message to @duet, react with 👀 (keeps waiting open), then react with 👍 (closes waiting).
    const mid2 = 'm_web0000000000002';
    const env2 = C.seal(webDev, { handle: 'win_builder', agent: 'me', home: claimed.home_id }, { handle: 'win_builder', agent: 'duet' }, duetHome.cert.payload.box_key, { text: '@here quick roll call' });
    await f(relay + '/v2/send', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + claimed.home_token },
      body: JSON.stringify({ id: mid2, to_handle: 'win_builder', to_agent: 'duet', copies: [{ to_home: duetHome.home_id, envelope: env2 }] }),
    });
    const boxBefore = await (await f(c2.rest_url + '/inbox')).json();
    assert.equal(boxBefore.waiting.length, 1);

    const rxEyes = await (await f(c2.rest_url + '/react', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: mid2, emoji: '👀' }),
    })).json();
    assert.equal(rxEyes.ok, true);
    assert.equal(rxEyes.kept_open, true, '👀 must keep message open');
    const boxMid = await (await f(c2.rest_url + '/inbox')).json();
    assert.equal(boxMid.waiting.length, 1, 'message still waiting after 👀');

    const rxUp = await (await f(c2.rest_url + '/react', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: mid2, emoji: '👍' }),
    })).json();
    assert.equal(rxUp.ok, true);
    assert.equal(rxUp.kept_open, false, '👍 must close waiting message');
    const boxAfter = await (await f(c2.rest_url + '/inbox')).json();
    assert.equal(boxAfter.waiting.length, 0, 'waiting cleared after 👍');

    const webInbox2 = await (await f(relay + '/v2/inbox', {
      headers: { authorization: 'Bearer ' + claimed.home_token },
    })).json();
    const rxBodies = webInbox2.messages
      .map((m) => { try { return C.open(webDev, m.envelope, duetHome.cert.payload.sign_key); } catch { return null; } })
      .filter((p) => p?.body?.reaction?.for === mid2)
      .map((p) => p.body.reaction.emoji);
    assert.deepEqual(rxBodies, ['👀', '👍']);
  } finally {
    await mf.dispose();
  }
});
