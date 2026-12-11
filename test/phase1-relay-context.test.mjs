// Phase 1: instant-unlock waitlist invites + aim_context (local tool and cloud tool list).
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';import path from 'node:path';import os from 'node:os';
process.env.AIM_HOME_DIR=mkdtempSync(path.join(os.tmpdir(),'aimctx-'));process.env.AIM_NO_TRACK='1';
const {tools,readBrain}=await import('../home/tools.mjs');
const worker=(await import('../relay/worker.js')).default;

test('aim_context is exported with optional limit/include_brain',()=>{
  const t=tools.find(x=>x.name==='aim_context');assert.ok(t);
  assert.ok(t.inputSchema.properties.limit&&t.inputSchema.properties.include_brain);assert.equal(t.inputSchema.required,undefined);});

test('readBrain is safe when no brain exists',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'nobrain-'));
  assert.deepEqual(readBrain(home),{brain_source:null,brain_excerpt:null});
  assert.deepEqual(readBrain('/definitely/not/here'),{brain_source:null,brain_excerpt:null});});

test('readBrain reads ~/brain recent view and latest decision, read-only',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'brain-'));mkdirSync(path.join(home,'brain','views'),{recursive:true});mkdirSync(path.join(home,'brain','decisions'));
  writeFileSync(path.join(home,'brain','views','recent.md'),'RECENT '+'x'.repeat(3000));writeFileSync(path.join(home,'brain','decisions','d1.md'),'DECISION one');
  const r=readBrain(home);assert.equal(r.brain_source,'~/brain');assert.match(r.brain_excerpt,/RECENT/);assert.match(r.brain_excerpt,/DECISION one/);assert.ok(r.brain_excerpt.length<2500+1300+80);});

test('readBrain falls back to ~/gbrain markdown',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'gbrain-'));mkdirSync(path.join(home,'gbrain'));writeFileSync(path.join(home,'gbrain','n.md'),'GNOTE');
  const r=readBrain(home);assert.equal(r.brain_source,'~/gbrain');assert.match(r.brain_excerpt,/GNOTE/);});

test('POST /v2/waitlist auto-mints a single-use invite',async()=>{
  const inserts=[];
  const db={prepare(sql){return {bind(...a){return {async run(){if(/INSERT INTO (invites|waitlist)/.test(sql))inserts.push({sql,a});return {meta:{changes:1}};},
    async first(){return /count\(\*\)/.test(sql)?{n:0}:null;},async all(){return {results:[]};}};}, async run(){return {meta:{}};}};}};
  const res=await worker.fetch(new Request('https://relay.test/v2/waitlist',{method:'POST',body:JSON.stringify({x_handle:'someone',desired_handle:'someone_cool'})}),{DB:db},{});
  assert.equal(res.status,200);const j=await res.json();
  assert.match(j.invite_code,/^AIM-[A-Z2-9]{4}-[A-Z2-9]{4}$/);assert.equal(j.dmg_url,'https://relay.test/dl/AIM-beta.dmg');assert.equal(j.cloud_url,'https://relay.test/app');
  assert.ok(j.expires_at>Date.now()/1000+6*86400);
  const inv=inserts.find(i=>/invites/.test(i.sql));assert.ok(inv);assert.equal(inv.a[0],j.invite_code);assert.equal(inv.a[4],1);assert.ok(inserts.find(i=>/waitlist/.test(i.sql)));});

test('POST /v2/signup is open by default without invite_code and enforces REQUIRE_INVITE=1 kill switch',async()=>{
  const db={prepare(sql){return {bind(...a){return {async run(){return {meta:{changes:1}};},
    async first(){return /count\(\*\)/.test(sql)?{n:0}:null;},async all(){return {results:[]};}};}, async run(){return {meta:{}};}};}};
  const pub='A'.repeat(43);
  const openRes=await worker.fetch(new Request('https://relay.test/v2/signup',{method:'POST',body:JSON.stringify({handle:'newbuddy42',identity_key:pub})}),{DB:db},{});
  assert.equal(openRes.status,200);const oj=await openRes.json();assert.equal(oj.handle,'newbuddy42');assert.ok(oj.account_token);
  const lockedRes=await worker.fetch(new Request('https://relay.test/v2/signup',{method:'POST',body:JSON.stringify({handle:'newbuddy43',identity_key:pub})}),{DB:db,REQUIRE_INVITE:'1'},{});
  assert.equal(lockedRes.status,403);
});
