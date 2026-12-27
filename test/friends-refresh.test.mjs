import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

for (const enabled of [false, true]) {
  test(`friend refresh keeps threads and only enriches visible friends (enabled=${enabled})`, async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mim-friends-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    // Give the child a synthetic account without touching the login Keychain.
    const account = JSON.stringify({handle:'owner', account_token:'acct', api_token:'local',
      home:{home_token:'home', home_id:'mac'}});
    mkdirSync(path.join(dir, 'secrets'));
    writeFileSync(path.join(dir, 'secrets', 'fixture.json'), account);
    writeFileSync(path.join(dir, 'security'),
      '#!/bin/sh\n[ "$5" = fixture ] || exit 44\necho \'' + account + '\'\n', {mode:0o700});

    let polls = 0, lookups = 0;
    const relay = http.createServer(async (req, res) => {
      res.setHeader('Content-Type','application/json');
      if (req.url === '/v2/friends') {
        if (++polls === 1) return req.socket.destroy();
        await delay(20);
        return res.end(JSON.stringify({friends:[{handle:'helper',state:'accepted'}]}));
      }
      if (req.url === '/v2/identity/helper') {
        lookups++;
        return res.end(JSON.stringify({identity_key:'key',homes:[]}));
      }
      res.end('{}');
    });
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    t.after(() => { relay.close(); relay.closeAllConnections(); });
    const portPicker = http.createServer();
    portPicker.listen(0, '127.0.0.1');
    await once(portPicker, 'listening');
    const port = portPicker.address().port;
    await new Promise(resolve => portPicker.close(resolve));

    const daemon = spawn(process.execPath, [fileURLToPath(new URL('../home/daemon.mjs',import.meta.url))], {
      env: {PATH:dir, HOME:dir, AIM_HOME_DIR:dir, AIM_KEY_NS:'fixture', AIM_AGENTS:'grok',
        AIM_PORT:String(port), AIM_RELAY:'http://127.0.0.1:'+relay.address().port,
        AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1', AIM_NO_MCP_AUTOCONFIG:'1', AIM_SELFTEST:'0',
        AIM_FRIENDS_MS:'100', ...(enabled ? {FRIENDS_ENABLED:'1'} : {})},
      stdio:['ignore','ignore','inherit']
    });
    t.after(async () => {
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon,'exit');
        daemon.kill();
        await exited;
      }
    });
    const end = Date.now()+10000;
    while (polls < 4 && Date.now() < end && daemon.exitCode === null) await delay(20);
    assert.ok(polls >= 4, 'daemon should retry after a dropped connection');
    const response = await fetch('http://127.0.0.1:'+port+'/api/threads', {headers:{'x-aim-token':'local'}});
    const {threads} = await response.json();
    assert.ok(threads.some(thread => thread.key === '@helper'));
    assert.equal(lookups, enabled ? 1 : 0);
  });
}
