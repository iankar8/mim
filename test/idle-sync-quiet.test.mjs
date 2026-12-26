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
