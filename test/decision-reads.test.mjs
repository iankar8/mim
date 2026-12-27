import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as A from '../client/aim.mjs';

test('external approvals reread disk per message and reuse only identical bounded text', async t => {
  await A.ready;
  const dir = mkdtempSync(join(tmpdir(), 'mim-decisions-'));
  const write = (name, text) => writeFileSync(join(dir, name), text, { mode: 0o700 });
  const device = A.newDevice(), sender = A.newDevice(), identity = A.newIdentity();
  const cert = A.certify(identity, {handle:'friend', home_id:'other', sign_key:sender.sign_pub, box_key:sender.box_pub, agents:['other']});
  const messages = Array.from({length:13}, (_, i) => ({
    id:'m'+i, from_handle:'friend', from_home:'other', to_agent:'bench',
    envelope:A.seal(sender, {handle:'friend',agent:'other',home:'other'}, {handle:'local',agent:'bench'}, device.box_pub, {text:'Fixture '+i}),
  }));
  // The only available agent is a local file queue. Stub both the keychain and the screening CLI.
  mkdirSync(join(dir,'secrets'));
  write('secrets/bench.json', JSON.stringify({handle:'local',api_token:'test',home:{handle:'local',home_id:'here',home_token:'fake',device,agents:['bench']}}));
  write('security', '#!/bin/sh\n[ "$1" = find-generic-password ] || exit 0\n[ "$5" = bench ] || exit 44\n/bin/cat "$HOME/secrets/bench.json"\n');
  write('codex', '#!/bin/sh\n[ "$5" = -o ] || exit 1\necho checked >> "$HOME/screens"\necho \'{"injection":false}\' > "$6"\n');
  mkdirSync(join(dir,'queue/bench'), {recursive:true});
  write('queue/bench/canary-state.json', JSON.stringify({at:Date.now(),ok:true,ran:1}));

  // Force changes just before specific reads in the synchronous dispatch burst.
  // The replacement swaps two verdicts without changing length or timestamps.
  const initial = Object.fromEntries(messages.map(({id}) => [id, 'decline']));
  Object.assign(initial, {m3:'approve',m4:'approve',m5:'approve',m6:'approve'});
  write('decisions.json', JSON.stringify(initial));
  write('probe.cjs', `
    const fs = require('node:fs'), file = process.env.HOME + '/decisions.json';
    const read = fs.readFileSync, parse = JSON.parse;
    fs.utimesSync(file, 100, 100);
    const changed = JSON.stringify({...parse(read(file, 'utf8')), m2:'approve', m3:'decline'});
    const attempts = [];
    let reads = 0, latest;
    fs.readFileSync = function(name, ...args) {
      if (name !== file) return read(name, ...args);
      latest = undefined;
      switch (reads++) {
        case 2:
          fs.writeFileSync(file+'.new', changed);
          fs.utimesSync(file+'.new', 100, 100);
          fs.renameSync(file+'.new', file);
          break;
        case 4: fs.writeFileSync(file, '{'); break;
        case 5: fs.unlinkSync(file); break;
        case 6:
          fs.writeFileSync(file, changed);
          throw Object.assign(new Error('interrupted read'), {code:'EIO'});
        case 8: fs.writeFileSync(file, JSON.stringify({...parse(changed), large:'日'.repeat(180000)})); break;
        case 10: fs.writeFileSync(file, changed); break;
      }
      return latest = read(name, ...args);
    };
    JSON.parse = function(text, ...args) {
      if (latest !== undefined && latest === text) attempts.push(reads - 1);
      return parse(text, ...args);
    };
    require('node:module').syncBuiltinESMExports();
    process.on('message', () => process.send({reads, attempts}));
  `);

  const listen = async server => { server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port; };
  const picker = createServer(), port = await listen(picker);
  await new Promise(resolve => picker.close(resolve));
  const acked = [];
  let page = messages.slice(0,12), live;
  const relay = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v2/inbox') return res.end(JSON.stringify({messages:page.splice(0)}));
    if (req.url === '/v2/identity/friend') return res.end(JSON.stringify({identity_key:identity.pub, homes:[{home_id:'other',cert}]}));
    if (req.url === '/v2/ack') acked.push(...JSON.parse(body).ids);
    res.end('{"ok":true,"tasks":[],"homes":[]}');
  });
  relay.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    live = socket;
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  });
  const relayPort = await listen(relay);
  const child = spawn(process.execPath, ['--max-old-space-size=48','--v8-pool-size=1','--require',join(dir,'probe.cjs'),fileURLToPath(new URL('../home/daemon.mjs',import.meta.url))], {
    cwd:dir, stdio:['ignore','ignore','inherit','ipc'],
    env:{HOME:dir, TMPDIR:dir, PATH:dir, UV_THREADPOOL_SIZE:'1', AIM_HOME_DIR:dir, AIM_KEY_NS:'bench', AIM_AGENTS:'bench',
      AIM_RELAY:'http://127.0.0.1:'+relayPort, AIM_PORT:String(port), AIM_NO_TRACK:'1', AIM_NO_UPDATE:'1', AIM_NO_RELAUNCH:'1',
      AIM_SELFTEST:'0', AIM_NO_MCP_AUTOCONFIG:'1', AIM_PROJECTS_IDLE_SYNC:'0', AIM_IDLE_QUEUE:'0', AIM_POLL_MS:'60000'},
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) { const exited = once(child,'exit'); child.kill(); await exited; }
    live?.destroy(); relay.close(); relay.closeAllConnections(); rmSync(dir, {recursive:true,force:true});
  });
  async function until(done) {
    const deadline = Date.now()+8000;
    while (!done()) {
      assert.equal(child.exitCode, null);
      assert.ok(Date.now()<deadline, 'timed out waiting for '+done);
      await wait(20);
    }
  }
  const held = () => readFileSync(join(dir,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    .filter(e => e.outcome==='held_for_ian').map(e => e.id).sort();
  const inbox = join(dir,'queue/bench/inbox');
  await until(() => live && acked.length===8 && existsSync(join(inbox,'m2.json')) && held().length===3);
  assert.deepEqual(acked.sort(), ['m0','m1','m10','m11','m3','m7','m8','m9']);
  assert.deepEqual(readdirSync(inbox), ['m2.json']);
  assert.deepEqual(held(), ['m4','m5','m6']);
  assert.equal(readFileSync(join(dir,'screens'),'utf8'), 'checked\n'.repeat(4));

  // Identical bytes on the next turn must be parsed afresh.
  page = [messages[12]];
  live.write(Buffer.from([0x81,4,...Buffer.from('wake')]));
  await until(() => acked.includes('m12'));
  const stats = once(child,'message');
  child.send('stats');
  const [counts] = await stats;
  assert.equal(counts.reads, 13);

  const decide = verdict => fetch('http://127.0.0.1:'+port+'/api/decide', {method:'POST',headers:{'x-aim-token':'test','content-type':'application/json'},body:JSON.stringify({id:'m4',verdict})});
  page = [messages[4]];
  assert.equal((await decide('decline')).status, 200);
  await until(() => acked.includes('m4'));
  assert.equal((await decide('approve')).status, 409);
  const saved = JSON.parse(readFileSync(join(dir,'decisions.json'),'utf8'));
  assert.deepEqual(saved, {...initial,m2:'approve',m3:'decline',m4:'decline'});
  assert.deepEqual(counts.attempts, [0,2,4,7,8,9,10,12]);
});
