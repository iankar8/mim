import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import * as A from '../client/aim.mjs';

test('a missed wake on an unreadable owner snapshot can deliver unrelated work only once', async t => {
  await A.ready;
  const dir=mkdtempSync(join(tmpdir(),'owner-wake-'));
  const handle='test', device=A.newDevice(), sender=A.newDevice(), identity=A.newIdentity();
  const from={handle,agent:'remote',home:'other'}, to={handle,agent:'me'};
  const cert=A.certify(identity,{handle,home_id:from.home,agents:[from.agent],
    sign_key:sender.sign_pub,box_key:sender.box_pub});
  const row=(id,body)=>({id,from_handle:handle,from_home:from.home,to_agent:to.agent,
    envelope:A.seal(sender,from,to,device.box_pub,body)});
  const titleFile=join(dir,'task-titles.json');
  mkdirSync(join(dir,'secrets'));
  writeFileSync(join(dir,'secrets/fixture.json'),JSON.stringify({handle,account_token:'local',api_token:'local',
    home:{device,handle,home_id:'local',home_token:'local',agents:[]}}));
  writeFileSync(join(dir,'security'),'#!/bin/sh\ncase "$1:$5" in\nfind-generic-password:fixture) /bin/cat "$HOME/secrets/fixture.json";;\nfind-generic-password:*) exit 44;;\nesac\n',{mode:0o700});

  let ws, child, reads=0, lists=0, onSnapshot=true, atOwnerAck;
  const wake=()=>ws.write(Buffer.from([0x81,2,123,125]));
  const ids=[], rows=[row('control',{receipt:'delivered',for:'old'})];
  const relay=createServer(async (req,res)=>{
    const json=value=>res.end(JSON.stringify(value));
    if(req.url==='/v2/inbox'){
      reads++;
      const messages=rows.filter(m=>!ids.includes(m.id));
      if(onSnapshot){
        onSnapshot=false;
        if(messages.some(m=>m.id==='owner'))rows.push(row('fresh',{text:'new message'}));
        wake();
        await wait(150);
      }
      return json({messages});
    }
    if(req.url==='/v2/identity/test')return json({identity_key:identity.pub,homes:[{home_id:from.home,cert}]});
    if(req.url==='/v2/task/list')lists++;
    if(req.url==='/v2/ack'){
      let data='';
      for await (const chunk of req)data+=chunk;
      const batch=JSON.parse(data).ids;
      if(batch.includes('owner'))atOwnerAck=readFileSync(titleFile,'utf8');
      ids.push(...batch);
    }
    json({ok:true,homes:[],tasks:[]});
  });
  relay.on('upgrade',(req,socket)=>{
    ws=socket;
    ws.on('error',()=>{});
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    ws.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  });
  t.after(async ()=>{
    if(child?.exitCode===null && !child.signalCode){
      const exited=once(child,'exit');
      child.kill();
      await exited;
    }
    ws?.destroy();
    relay.closeAllConnections();
    relay.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const listen=async server=>{
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    return server.address().port;
  };
  const relayPort=await listen(relay), picker=createServer(), port=await listen(picker);
  await new Promise(done=>picker.close(done));
  child=spawn(process.execPath,[fileURLToPath(new URL('../home/main.mjs',import.meta.url))],{
    cwd:dir,stdio:['ignore','ignore','inherit'],env:{HOME:dir,PATH:dir,AIM_HOME_DIR:dir,AIM_WORK_DIR:dir,
      AIM_KEY_NS:'fixture',AIM_AGENTS:',',AIM_RELAY:'http://127.0.0.1:'+relayPort,AIM_PORT:String(port),
      AIM_POLL_MS:'60000',AIM_NO_TRACK:'1',AIM_NO_UPDATE:'1',AIM_NO_MCP_AUTOCONFIG:'1',
      AIM_NO_RELAUNCH:'1',AIM_SELFTEST:'0',AIM_PROJECTS_IDLE_SYNC:'0',AIM_IDLE_QUEUE:'0'}
  });
  const until=async check=>{
    for(let i=0;i<400;i++){
      assert.equal(child.exitCode,null);
      if(check())return;
      await wait(20);
    }
    assert.fail('timed out waiting for '+check);
  };
  await until(()=>ids.includes('control'));
  await wait(700);
  // Legacy pollers do not retain a mid-read wake. Match the clean page's
  // read count on both paths, without introducing a second automatic retry.
  const cleanReads=reads;
  assert.ok(cleanReads===1||cleanReads===2);
  writeFileSync(titleFile,'partial');
  rows.push(row('owner',{task:{id:'t_01234567',title:'pending'}}));
  onSnapshot=true;
  wake();
  await until(()=>reads>cleanReads);
  await wait(2550);
  assert.equal(reads-cleanReads,cleanReads);
  assert.deepEqual(ids,cleanReads===2?['control','fresh']:['control']);
  assert.equal(readFileSync(titleFile,'utf8'),'partial');
  assert.equal(lists,0);

  writeFileSync(titleFile,'{"t_99999999":"keep"}');
  wake();
  await until(()=>ids.includes('owner')&&ids.includes('fresh')&&lists===1);
  await wait(150);
  assert.equal(reads,cleanReads*2+1);
  assert.deepEqual(ids.slice().sort(),['control','fresh','owner']);
  assert.equal(lists,1);
  assert.deepEqual(JSON.parse(atOwnerAck),{t_99999999:'keep',t_01234567:'pending'});
});
