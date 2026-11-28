// MIM inbox reliability: a stalled Keychain can't hang or masquerade as "no secret",
// and a tool call waits for a restarting home instead of racing it with a one-shot call.
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,chmodSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import http from 'node:http';
const stubDir=mkdtempSync(path.join(tmpdir(),'mim-kc-'));
const stub=body=>{const f=path.join(stubDir,'security');writeFileSync(f,'#!/bin/sh\n'+body+'\n');chmodSync(f,0o755);};
process.env.PATH=stubDir+':'+process.env.PATH;process.env.AIM_KEYCHAIN_TIMEOUT_MS='1500';
const mac=process.platform==='darwin';
test('missing secret returns null',{skip:!mac},async()=>{stub('exit 44');const {getSecret}=await import('../home/keychain.mjs?a');assert.equal(getSecret('x'),null);});
test('stalled Keychain read throws quickly instead of hanging or returning null',{skip:!mac},async()=>{stub('sleep 20');const {getSecret}=await import('../home/keychain.mjs?b');const t=Date.now();
  assert.throws(()=>getSecret('x'),/timed out/);assert.ok(Date.now()-t<5000);});
test('stalled Keychain write throws quickly',{skip:!mac},async()=>{stub('sleep 20');const {setSecret}=await import('../home/keychain.mjs?c');const t=Date.now();
  assert.throws(()=>setSecret('x',{a:1}),/timed out/);assert.ok(Date.now()-t<5000);});
test('tool call waits for a restarting home instead of falling back',{skip:!mac},async()=>{
  stub(`echo '{"api_token":"tok"}'`);const dir=mkdtempSync(path.join(tmpdir(),'mim-home-'));
  const srv=http.createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify(q.url==='/api/status'?{ok:true}:{tasks:[],from_home:true}));});
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));const port=srv.address().port;await new Promise(r=>srv.close(r));
  writeFileSync(path.join(dir,'api.json'),JSON.stringify({port}));process.env.AIM_HOME_DIR=dir;process.env.AIM_MCP_AGENT='codex';
  setTimeout(()=>srv.listen(port,'127.0.0.1'),3000);   // home comes back 3 s into the call
  const {call}=await import('../home/tools.mjs?d');const r=await call('aim_tasks',{});srv.close();
  assert.equal(r.from_home,true);assert.notEqual(r.via,'once');});
test('unchanged secrets skip redundant Keychain writes and write only on mutation',{skip:!mac},async()=>{
  const callsFile=path.join(stubDir,'kc-calls.log');
  stub(`echo "$@" >> "${callsFile}"\nif [ "$1" = "find-generic-password" ]; then echo '{"api_token":"tok","pins":{}}'; fi`);
  const {getSecret,setSecret,delSecret}=await import('../home/keychain.mjs?e');
  const read=getSecret('mac_dirty');assert.equal(read.api_token,'tok');
  // Unchanged write after read: must not invoke security add-generic-password
  setSecret('mac_dirty',{api_token:'tok',pins:{}});
  const afterRead=await import('node:fs').then(fs=>fs.readFileSync(callsFile,'utf8').trim().split('\n'));
  assert.equal(afterRead.filter(l=>l.startsWith('add-generic-password')).length,0);
  // Real change: invokes security add-generic-password once, then skips duplicate
  setSecret('mac_dirty',{api_token:'tok',pins:{ian:'pub1'}});
  setSecret('mac_dirty',{api_token:'tok',pins:{ian:'pub1'}});
  const afterChange=await import('node:fs').then(fs=>fs.readFileSync(callsFile,'utf8').trim().split('\n'));
  assert.equal(afterChange.filter(l=>l.startsWith('add-generic-password')).length,1);
  delSecret('mac_dirty');
});
test('phoneChannel skips store.set on idle ticks when nothing changed',async()=>{
  const {phoneChannel}=await import('../home/phone.mjs');
  let writes=0;
  const initial={chan:'c1',token:'t1',k:'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',after:0,pushed:{},nonces:{},cred:{id:'id1',pub:'p1',count:0}};
  const ch=phoneChannel({
    relay:'https://relay.test',
    store:{get:()=>structuredClone(initial),set:()=>{writes++;},del:()=>{}},
    getHome:()=>({api:async()=>({msgs:[]})}),
    held:()=>[],decide:async()=>[200,{}],log:()=>{},every:60000,
  });
  try{await ch.tick();await ch.tick();await ch.tick();assert.equal(writes,0);}
  finally{ch.stop();}
});
