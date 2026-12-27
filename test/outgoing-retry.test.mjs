import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import * as A from '../client/aim.mjs';
import {createThreads} from '../home/threads.mjs';

test('Spotlight and Activity share one explicit retry per outgoing job', async t => {
  await A.ready;
  const dir = mkdtempSync(join(tmpdir(), 'mim-retry-'));
  const identity = A.newIdentity(), remote = A.newDevice();
  const cert = A.certify(identity, {handle:'owner', home_id:'other', agents:['remote'],
    sign_key:remote.sign_pub, box_key:remote.box_pub});
  const account = JSON.stringify({handle:'owner', api_token:'fake', account_token:'acct',
    home:{handle:'owner', home_id:'local', home_token:'home', device:A.newDevice(), agents:[]}});
  mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir, 'secrets', 'fixture.json'), account);
  // Only a synthetic Keychain is available on the child's PATH.
  writeFileSync(join(dir, 'security'), '#!/bin/sh\n[ "$1" = find-generic-password ] || exit 0\n[ "$5" = fixture ] || exit 44\necho \'' + account + '\'\n', {mode:0o700});
  const file = join(dir, 'outbox-files', 'staged.bin'), log = join(dir, 'threads.jsonl');
  mkdirSync(join(dir, 'outbox-files'));
  const sends = [];
  let failures = 2, uploads = 0, holdSend = true, pending, daemon;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader('content-type','application/json');
    if (req.url === '/v2/identity/owner') return res.end(JSON.stringify({identity_key:identity.pub, homes:[{home_id:'other', cert}]}));
    if (req.url === '/v2/blob?to=owner') {
      uploads++;
      if (failures) { failures--; res.statusCode = 503; return res.end('{"error":"offline"}'); }
      return res.end('{"blob":"fixture"}');
    }
    if (req.url === '/v2/send') {
      sends.push(JSON.parse(Buffer.concat(chunks)).id);
      if (holdSend && !pending) { pending = res; return; }
    }
    res.end('{"ok":true,"homes":[],"tasks":[],"messages":[]}');
  });
  t.after(async () => {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit');
      daemon.kill();
      await exited;
    }
    relay.close();
    relay.closeAllConnections();
    rmSync(dir, {recursive:true, force:true});
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const picker = createServer().listen(0, '127.0.0.1');
  await once(picker, 'listening');
  const port = picker.address().port;
  await new Promise(resolve => picker.close(resolve));
  // Pause only the first scan of the synthetic binding created in the final case.
  const preload = join(dir, 'pause-scan.cjs');
  writeFileSync(preload, `
    const fs = require('node:fs/promises'), read = fs.readdir;
    const sessions = require('node:path').join(process.env.HOME, '.codex', 'sessions');
    let held = false;
    fs.readdir = async function (path, ...args) {
      if (!held && path === sessions && require('node:fs').existsSync(path)) {
        held = true;
        await new Promise(resolve => { process.once('message', resolve); process.send('scanning'); });
      }
      return read.call(this, path, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  daemon = spawn(process.execPath, ['--v8-pool-size=1', '--max-old-space-size=48', '--require', preload,
    fileURLToPath(new URL('../home/daemon.mjs', import.meta.url))], {
    cwd:dir, stdio:['ignore','ignore','inherit','ipc'],
    env:{HOME:dir, PATH:dir, AIM_HOME_DIR:dir, AIM_WORK_DIR:dir, AIM_KEY_NS:'fixture', AIM_AGENTS:',',
      AIM_PORT:String(port), AIM_RELAY:'http://127.0.0.1:' + relay.address().port,
      AIM_SELFTEST:'0', AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1', AIM_NO_MCP_AUTOCONFIG:'1',
      AIM_PROJECTS_IDLE_SYNC:'0', CLOUDFLARE_CF_FETCH_ENABLED:'false', UV_THREADPOOL_SIZE:'1'}
  });
  async function api(path, body) {
    const r = await fetch('http://127.0.0.1:' + port + '/api/' + path, {
      headers:{'x-aim-token':'fake','content-type':'application/json'}, signal:AbortSignal.timeout(10000),
      ...(body && {method:'POST', body:JSON.stringify(body)})});
    return {code:r.status, data:await r.json()};
  }
  async function until(check) {
    const end = Date.now() + 10000;
    while (!await check()) {
      assert.ok(daemon.exitCode === null && Date.now() < end, 'daemon did not reach expected state');
      await delay(15);
    }
  }
  await until(() => api('tray').then(r => r.code === 200, () => false));
  const send = async () => {
    writeFileSync(file, 'original bytes');
    const r = await api('send', {from:'me', to:'@owner/remote', text:'test', file});
    assert.equal(r.code, 502);
    assert.ok(r.data.id);
    return r.data.id;
  };
  const spotlight = id => api('suggestions/exec', {id:'retry_' + id});
  const id = await send();
  assert.equal((await spotlight(id)).code, 503);
  assert.equal(uploads, 2);
  assert.deepEqual(sends, []);
  assert.equal(readFileSync(file, 'utf8'), 'original bytes');
  assert.ok((await api('suggestions')).data.suggestions.some(s => s.id === 'retry_' + id));
  const stored = () => createThreads({dir, handle:'owner'}).getById(id);
  assert.equal(stored().status, 'failed');
  assert.equal(stored().status_note, 'offline');

  const retry = api('retry', {id});
  let overlap;
  try {
    await until(() => pending);
    overlap = await spotlight(id);
  } finally {
    pending?.end('{"ok":true}');
    pending = null;
  }
  assert.deepEqual(await retry, {code:200, data:{ok:true, id}});
  assert.equal(overlap.code, 404);
  assert.equal(uploads, 3);
  assert.deepEqual(sends, [id]);
  assert.equal(stored().status, 'sent');
  assert.ok(!stored().status_note);
  await until(() => !existsSync(file));

  // A failed append *after* relay acceptance must not make a delivered job retryable.
  failures = 1;
  const second = await send();
  const writing = api('retry', {id:second});
  await until(() => pending);
  renameSync(log, log + '.saved');
  mkdirSync(log);
  pending.end('{"ok":true}');
  assert.equal((await writing).code, 502);
  rmSync(log, {recursive:true});
  renameSync(log + '.saved', log);
  assert.equal((await api('retry', {id:second})).code, 404);
  assert.deepEqual(sends, [id, second]);
  assert.equal(uploads, 5);
  await until(() => !existsSync(file));

  await t.test('a stale Spotlight scan cannot claim a failed Activity retry', async () => {
    holdSend = false;
    failures = 2;
    const third = await send();
    mkdirSync(join(dir, '.codex', 'sessions'), {recursive:true});
    writeFileSync(join(dir, 'codex-thread.json'), JSON.stringify({id:'10000000-0000-0000-0000-000000000000'}));
    const scanning = once(daemon, 'message', {signal:AbortSignal.timeout(5000)});
    const [stale, activity] = await Promise.all([spotlight(third), (async () => {
      try {
        assert.equal((await scanning)[0], 'scanning');
        return await api('retry', {id:third});
      } finally {
        daemon.send('release');
      }
    })()]);
    assert.deepEqual(activity, {code:502, data:{error:'offline'}});
    assert.equal(stale.code, 404);
    assert.equal(uploads, 7);
    assert.deepEqual(sends, [id, second]);
    assert.equal(readFileSync(file, 'utf8'), 'original bytes');
    assert.deepEqual(await spotlight(third), {code:200,
      data:{ok:true, executed:'retry', id:'retry_' + third, message_id:third}});
    assert.equal(uploads, 8);
    assert.deepEqual(sends, [id, second, third]);
    await until(() => !existsSync(file));
  });
});
