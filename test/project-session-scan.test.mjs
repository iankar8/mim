import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {checkProjectFreshness,formatProjectMd,pickIdleSyncCandidate} from '../home/projects.mjs';

const day=86400e3;
const start=Date.UTC(2022,0,1);
const at=second=>start+1000*second;

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'project-session-check-'));
  const roots={codex:'.codex/sessions',claude:'.claude/projects',agy:'.gemini/antigravity-cli/brain'};
  function project(slug,second,agents=['codex','claude','agy'],state={}){
    const d=path.join(dir,'projects',slug);
    fs.mkdirSync(d,{recursive:true});
    fs.writeFileSync(path.join(d,'PROJECT.md'),formatProjectMd({slug,agents,updated_at:new Date(at(second)).toISOString()},'Example'));
    fs.writeFileSync(path.join(d,'sync-state.json'),JSON.stringify(state));
    return slug;
  }
  function file(agent,key,second,size=3100){
    const name=agent==='agy'?key+'/.system_generated/logs/transcript.jsonl':key+'.jsonl';
    const p=path.join(dir,roots[agent],name);
    fs.mkdirSync(path.dirname(p),{recursive:true});
    fs.writeFileSync(p,Buffer.alloc(size));
    fs.utimesSync(p,new Date(at(second)),new Date(at(second)));
    return p;
  }
  const reads=[];
  const stat=fs.statSync;
  const hook=t.mock.method(fs,'statSync',function(p,...args){
    if(String(p).endsWith('.jsonl'))reads.push(p);
    return stat(p,...args);
  });
  syncBuiltinESMExports();
  t.after(()=>{
    hook.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const check=(slug,sessionScans)=>checkProjectFreshness(dir,slug,{homeDir:dir,sessionScans});
  return {dir,project,file,reads,check};
}

test('quiet idle checks inspect sessions once per agent and rescan on the next tick',async t=>{
  const {dir,project,file,reads}=fixture(t);
  const agents=['codex','claude','agy'];
  for(let i=0;i<20;i++)project('proj-'+String(i).padStart(2,'0'),30-i);
  project('cooldown',0,agents,{last_synced_at:Date.now()-day/2});
  for(const agent of agents)file(agent,'old',1);
  assert.equal(await pickIdleSyncCandidate(dir,{homeDir:dir}),null);
  assert.equal(reads.length,3);
  // A file exactly at the first matching cutoff is still old.
  file('codex','old',20);
  const result=await pickIdleSyncCandidate(dir,{homeDir:dir});
  assert.deepEqual(result,{slug:'proj-11',stale_sources:['codex:1 session']});
  assert.equal(reads.length,7);
});

test('a shared scan preserves per-project time filters, depth, skips, size and top results',async t=>{
  const {project,file,check,reads}=fixture(t);
  const scans=new Map();
  for(const agent of ['codex','claude','agy']){
    for(let i=1;i<=12;i++)file(agent,'item-'+i,i);
    file(agent,'too-small',50,agent==='agy'?3000:800);
  }
  for(const ignored of ['.git','node_modules','previous-codex-work','brain-state-runner-1']){
    file('codex',ignored+'/ignored',60);
  }
  file('codex','a/b/c/d/e/ignored',90);
  file('claude','a/b/c/ignored',80);
  file('codex','a/b/c/d/included',13,801);
  file('claude','a/b/included',13,801);
  const first=await check(project('first',2),scans);
  assert.deepEqual(first.stale_sources,['codex:6 sessions','claude:6 sessions','agy:4 sessions']);
  assert.deepEqual(first.changed_sessions.codex.map(f=>f.mtime),[13,12,11,10,9,8].map(at));
  assert.deepEqual(first.changed_sessions.claude.map(f=>f.mtime),[13,12,11,10,9,8].map(at));
  assert.deepEqual(first.changed_sessions.agy.map(f=>f.mtime),[12,11,10,9].map(at));
  const count=reads.length;
  assert.deepEqual((await check(project('stricter',12),scans)).stale_sources,['codex:1 session','claude:1 session']);
  assert.deepEqual((await check(project('other',11,['agy']),scans)).stale_sources,['agy:1 session']);
  assert.equal(reads.length,count);
  for(const i of [0,3,4,1,11,10,12,13]){
    const slug=project('case-'+i,i);
    assert.deepEqual(await check(slug,scans),await check(slug));
  }
});

test('a stricter cutoff after 60 matches can reveal a newer file later in traversal',async t=>{
  const {dir,project,file,check}=fixture(t);
  const scans=new Map();
  for(let i=0;i<61;i++)file('codex','item-'+i,3);
  const root=path.join(dir,'.codex/sessions');
  const last=path.join(root,fs.readdirSync(root).at(-1));
  fs.utimesSync(last,new Date(at(30)),new Date(at(30)));
  const earlier=await check(project('earlier',1),scans);
  assert.deepEqual(earlier.changed_sessions.codex.map(f=>f.mtime),Array(6).fill(at(3)));
  const later=await check(project('later',3),scans);
  assert.deepEqual(later.changed_sessions.codex.map(f=>f.path),[last]);
});

test('a short scan after an error or deadline never masks a later complete check',async t=>{
  const {dir,project,file,check}=fixture(t);
  const slug=project('target',1,['codex']);
  const f=file('codex','s',2);
  const scans=new Map();
  const root=path.join(dir,'.codex/sessions');
  fs.rmSync(f);
  fs.symlinkSync(path.join(root,'missing'),f);
  assert.equal((await check(slug,scans)).stale,false);
  fs.unlinkSync(f);
  file('codex','s',2);
  assert.equal((await check(slug,scans)).stale,true);
  const timed=new Map();
  let now=start;
  const clock=t.mock.method(Date,'now',()=>{now+=700;return now;});
  try{assert.equal((await check(slug,timed)).stale,false);}
  finally{clock.mock.restore();}
  assert.equal((await check(slug,timed)).stale,true);
  assert.ok(fs.existsSync(root));
});
