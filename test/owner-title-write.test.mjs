import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as A from '../client/aim.mjs';

test('owner task titles are saved together before ACK and retried intact after a failed save', async t => {
  await A.ready;
  const dir = mkdtempSync(join(tmpdir(), 'mim-owner-titles-'));
  const titleFile = join(dir, 'task-titles.json');
  const disk = () => JSON.parse(readFileSync(titleFile, 'utf8'));
  const device = A.newDevice(), sender = A.newDevice();
  const directories = {};
  for (const handle of ['test', 'other']) {
    const identity = A.newIdentity();
    const cert = A.certify(identity, {handle, home_id:'sender', sign_key:sender.sign_pub, box_key:sender.box_pub, agents:['claude']});
    directories[handle] = {identity_key:identity.pub, homes:[{home_id:'sender',cert}]};
  }
  function signed(id, body, to='me', handle='test') {
    const envelope = A.seal(sender, {handle,agent:'claude',home:'sender'},
      {handle:'test',agent:to}, device.box_pub, body);
    return {id,from_handle:handle,from_home:'sender',to_agent:to,envelope};
  }
  const task = (id,key,title,to,handle) => signed(id,{task:{id:key,title}},to,handle);
  const acked = new Set(), snapshots = [];
  let page = [], polls = 0, lists = 0;
  const relay = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const send = value => res.end(JSON.stringify(value));
    if (req.url === '/v2/inbox') {
      polls++;
      return send({messages:page.filter(row => !acked.has(row.id))});
    }
    if (req.url.startsWith('/v2/identity/')) return send(directories[req.url.split('/').pop()]);
    if (req.url === '/v2/task/list') { lists++; return send({tasks:[]}); }
    if (req.url === '/v2/ack') {
      const {ids} = JSON.parse(Buffer.concat(chunks));
      for (const id of ids) acked.add(id);
      snapshots.push({ids, titles:existsSync(titleFile) ? readFileSync(titleFile,'utf8') : null});
    }
    send({ok:true,homes:[]});
  });
  relay.on('upgrade', (_req,socket) => socket.destroy());
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server,'listening');
    return server.address().port;
  }
  const relayPort = await listen(relay);
  const picker = createServer(), port = await listen(picker);
  await new Promise(resolve => picker.close(resolve));
  mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir,'secrets/bench.json'), JSON.stringify({handle:'test', api_token:'local',
    home:{device, home_id:'receiver', handle:'test', home_token:'test', agents:['bench']}}), {mode:0o600});
  writeFileSync(join(dir,'security'), '#!/bin/sh\ncase "$1:$5" in\nfind-generic-password:bench) /bin/cat "$HOME/secrets/bench.json";;\nfind-generic-password:*) exit 44;;\nesac\n', {mode:0o700});
  // Count actual atomic replacements. Fail only the title rename, leaving all other I/O intact.
  writeFileSync(join(dir,'probe.cjs'), `
    const fs = require('node:fs'), rename = fs.renameSync;
    fs.renameSync = function(from,to) {
      if (!String(to).endsWith('/task-titles.json')) return rename(from,to);
      if (fs.existsSync('fail-save')) {
        fs.appendFileSync('attempts','x');
        throw new Error('interrupted save');
      }
      rename(from,to);
      fs.appendFileSync('writes','x');
    };
    // Observe issue order in the client, independent of which socket the server reads first.
    const http = require('node:http'), end = http.ClientRequest.prototype.end;
    http.ClientRequest.prototype.end = function(...args) {
      if (this.path==='/v2/task/list') fs.appendFileSync('request-order','L');
      if (this.path==='/v2/ack') fs.appendFileSync('request-order','A');
      return end.apply(this,args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const writes = () => readFileSync(join(dir,'writes'),'utf8').length;
  let child;
  function start() {
    child = spawn(process.execPath, ['--require',join(dir,'probe.cjs'),fileURLToPath(new URL('../home/main.mjs',import.meta.url))], {
      cwd:dir, stdio:['ignore','ignore','inherit'], env:{PATH:dir, HOME:dir, AIM_HOME_DIR:dir, AIM_WORK_DIR:dir,
        AIM_KEY_NS:'bench', AIM_PORT:String(port), AIM_RELAY:'http://127.0.0.1:'+relayPort, AIM_POLL_MS:'150',
        AIM_AGENTS:'bench', AIM_NO_UPDATE:'1', AIM_NO_TRACK:'1', AIM_SELFTEST:'0', AIM_NO_MCP_AUTOCONFIG:'1',
        AIM_PROJECTS_IDLE_SYNC:'0', AIM_IDLE_QUEUE:'0'}
    });
  }
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) {
      const exit = once(child,'exit');
      child.kill();
      await exit;
    }
  }
  t.after(async () => {
    await stop();
    relay.closeAllConnections();
    relay.close();
    rmSync(dir,{recursive:true,force:true});
  });
  async function until(label, check) {
    const end = Date.now()+20000;
    while (Date.now() < end) {
      assert.equal(child.exitCode,null);
      if (check()) return;
      await wait(30);
    }
    assert.fail('Timed out waiting for '+label);
  }

  const a='t_00000001', b='t_00000002', c='t_00000003', d='t_00000004';
  page = [task('first',a,'Original'), task('first',a,'Duplicate message'),
    task('second',b,'x'.repeat(260)), task('third',a,'Last title')];
  start();
  await until('first owner page', () => acked.size===3 && lists===1);
  const expected = {[a]:'Last title',[b]:'x'.repeat(200)};
  const postsForThree = snapshots.length;
  assert.equal(writes(),1);
  assert.deepEqual(disk(),expected);
  for (const snap of snapshots) assert.deepEqual(JSON.parse(snap.titles),expected);
  const rename = await fetch('http://127.0.0.1:'+port+'/api/task/rename', {
    method:'POST', headers:{'x-aim-token':'local'},body:JSON.stringify({id:a,title:'Renamed'})
  });
  assert.equal(rename.status,200);
  expected[a]='Renamed';
  assert.deepEqual(disk(),expected);
  assert.equal(writes(),2);

  writeFileSync(join(dir,'fail-save'),'');
  page = [task('fourth',c,'Pending'), task('agent',d,'Separate agent task','bench'),
    task('bad','invalid','Bad ID'), task('other',a,'Not ours','me','other'), task('fifth',b,'Second edit')];
  await until('independent tasks', () => ['agent','bad','other'].every(id=>acked.has(id)) && existsSync(join(dir,'attempts')));
  const last = polls;
  await until('failed save retry', () => polls >= last+2);
  assert.equal(acked.size,6);
  assert.deepEqual(disk(),expected);
  assert.equal(readdirSync(dir).filter(f=>f.startsWith('task-titles.json.tmp.')).length,0);
  assert.equal(JSON.parse(readFileSync(join(dir,'queue/bench/tasks/'+d+'.json'),'utf8')).title,'Separate agent task');
  assert.equal(lists,1);
  rmSync(join(dir,'fail-save'));
  await until('retry after disk recovery', () => acked.size===8 && lists===2);
  expected[b]='Second edit'; expected[c]='Pending';
  assert.deepEqual(disk(),expected);
  assert.equal(writes(),3);
  for (const snap of snapshots.filter(x=>x.ids.includes('fourth')||x.ids.includes('fifth'))) {
    assert.deepEqual(JSON.parse(snap.titles),expected);
  }

  await stop();
  const before = polls;
  acked.delete('first');
  page = [task('first',a,'Stale replay'), task('final',b,'After restart')];
  start();
  await until('restart', () => polls>before && acked.has('final'));
  expected[b]='After restart';
  assert.deepEqual(disk(),expected);
  assert.equal(writes(),4);

  // An unreadable snapshot must never turn into a partial title file.
  writeFileSync(titleFile,'{"incomplete":');
  page = [task('next',b,'Read recovered')];
  const broken = polls;
  await until('unreadable snapshot', () => polls >= broken+3);
  assert.equal(acked.has('next'),false);
  assert.equal(readFileSync(titleFile,'utf8'),'{"incomplete":');
  writeFileSync(titleFile,JSON.stringify(expected));
  await until('repaired snapshot', () => acked.has('next'));
  expected[b]='Read recovered';
  assert.deepEqual(disk(),expected);
  assert.equal(writes(),5);

  // Interleaving a receipt must not split a batch when ACK batching is enabled.
  // Without batching, both pages still send one ACK per completed message.
  for (const first of ['receipt','owner']) {
    const before = snapshots.length, replacements = writes();
    const receipt = signed(first+'-r',{receipt:'delivered',for:'old'});
    const tasks = [task(first+'-a',a,'A '+first),task(first+'-b',b,'B '+first)];
    writeFileSync(join(dir,'request-order'),'');
    page = first==='receipt' ? [receipt,...tasks] : [tasks[0],receipt,tasks[1]];
    await until('mixed '+first, () => page.every(row => acked.has(row.id)));
    expected[a]='A '+first; expected[b]='B '+first;
    assert.equal(writes(),replacements+1);
    assert.equal(snapshots.length-before,postsForThree);
    // Only an earlier receipt can start an unbatched ACK before the list.
    const earlier = first==='receipt' && postsForThree===3 ? 1 : 0;
    assert.equal(readFileSync(join(dir,'request-order'),'utf8'),
      'A'.repeat(earlier)+'L'+'A'.repeat(postsForThree-earlier));
    for (const snap of snapshots.slice(before)) {
      if (tasks.some(row=>snap.ids.includes(row.id))) assert.deepEqual(JSON.parse(snap.titles),expected);
    }
  }
});
