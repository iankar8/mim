import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,utimesSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createProject,pickIdleSyncCandidate} from '../home/projects.mjs';

test('idle sync skips re-checking quiet projects until the recheck window passes',async()=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'aim-idle-quiet-'));
  const home=mkdtempSync(path.join(os.tmpdir(),'aim-idle-quiet-home-'));
  try{
    createProject(dir,{slug:'alpha',title:'Alpha',agents:['codex']});
    createProject(dir,{slug:'beta',title:'Beta',agents:['codex']});
    const quiet=new Map();
    assert.equal(await pickIdleSyncCandidate(dir,{homeDir:home,quiet}),null);
    assert.deepEqual([...quiet.keys()].sort(),['alpha','beta']);
    // New Codex activity while the user stays idle: not re-scanned inside the window.
    const sess=path.join(home,'.codex','sessions','2026','12','01');
    mkdirSync(sess,{recursive:true});
    const f=path.join(sess,'rollout-new.jsonl'),soon=new Date(Date.now()+5000);
    writeFileSync(f,'{"type":"user"}\n'.repeat(80));utimesSync(f,soon,soon);
    assert.equal(await pickIdleSyncCandidate(dir,{homeDir:home,quiet}),null);
    // Once the window has passed (or without the map), the activity is found.
    const later=await pickIdleSyncCandidate(dir,{homeDir:home,quiet,recheckMs:0});
    assert.equal(later?.slug,'alpha');
    assert.deepEqual(later.stale_sources,['codex:1 session']);
    assert.equal((await pickIdleSyncCandidate(dir,{homeDir:home}))?.slug,'alpha');
  }finally{
    rmSync(dir,{recursive:true,force:true});
    rmSync(home,{recursive:true,force:true});
  }
});

test('quiet window: still skipped at 899 s, re-checked at 900 s; early stale return and cooldown are handled',async()=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'aim-idle-quiet-'));
  const home=mkdtempSync(path.join(os.tmpdir(),'aim-idle-quiet-home-'));
  try{
    // alpha watches Claude (no activity); beta and gamma watch Codex, which gets a new session.
    createProject(dir,{slug:'alpha',title:'alpha',agents:['claude']});
    for(const s of ['beta','gamma'])createProject(dir,{slug:s,title:s,agents:['codex']});
    const sess=path.join(home,'.codex','sessions','2026','12','01');
    mkdirSync(sess,{recursive:true});
    const f=path.join(sess,'rollout-new.jsonl'),soon=new Date(Date.now()+5000);
    writeFileSync(f,'{"type":"user"}\n'.repeat(80));utimesSync(f,soon,soon);
    // A quiet mark 899 s old still hides beta, so gamma is picked; alpha, checked before it, is marked quiet.
    const quiet=new Map([['beta',Date.now()-899e3]]);
    assert.equal((await pickIdleSyncCandidate(dir,{homeDir:home,quiet}))?.slug,'gamma');
    assert.equal(quiet.has('alpha'),true,'a project the loop moved past is marked quiet before a later stale return');
    assert.equal(quiet.has('gamma'),false,'a stale project is never marked quiet');
    // At 900 s the mark has expired: beta is re-checked and picked (alpha stays hidden by its fresh mark).
    quiet.set('beta',Date.now()-900e3);
    assert.equal((await pickIdleSyncCandidate(dir,{homeDir:home,quiet}))?.slug,'beta');
    // Without activity, a full pass marks every checked project quiet.
    rmSync(f);
    const q2=new Map();
    assert.equal(await pickIdleSyncCandidate(dir,{homeDir:home,quiet:q2}),null);
    assert.deepEqual([...q2.keys()].sort(),['alpha','beta','gamma']);
    // A project in its daily cooldown is skipped as before and is not marked quiet.
    const q3=new Map(),statePath=path.join(dir,'projects','gamma','sync-state.json');
    mkdirSync(path.dirname(statePath),{recursive:true});
    writeFileSync(statePath,JSON.stringify({last_synced_at:Date.now()}));
    assert.equal(await pickIdleSyncCandidate(dir,{homeDir:home,quiet:q3}),null);
    assert.deepEqual([...q3.keys()].sort(),['alpha','beta']);
  }finally{
    rmSync(dir,{recursive:true,force:true});
    rmSync(home,{recursive:true,force:true});
  }
});
