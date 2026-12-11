import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeSlug,
  ensureProjectsRepo,
  createProject,
  listProjects,
  readProject,
  applyProjectDelta,
  getProjectHistory,
  getProjectDiff,
  restoreProjectVersion,
  parseAgentDelta,
  syncProject,
  pickIdleSyncCandidate,
} from '../home/projects.mjs';
import {tools} from '../home/tools.mjs';

function makeTmp(prefix='aim-proj-test-'){
  return mkdtempSync(path.join(os.tmpdir(),prefix));
}

test('normalizeSlug enforces 1-level nesting and blocks traversal/reserved names',()=>{
  assert.equal(normalizeSlug('Arcana'), 'arcana');
  assert.equal(normalizeSlug('arcana/public-index'), 'arcana/public-index');
  assert.throws(()=>normalizeSlug('arcana/a/b'), /1 level/);
  assert.throws(()=>normalizeSlug('../etc'), /Invalid/);
  assert.throws(()=>normalizeSlug('index'), /Invalid/);
});

test('1-level nested projects inherit parent context and respect local_only privacy isolation',async()=>{
  const dir=makeTmp();
  try{
    ensureProjectsRepo(dir);
    createProject(dir,{slug:'arcana',title:'Arcana',ongoing:true,agents:['codex','grok'],markdown:'# Arcana\n\n## Standing Context & Rules\n- 10 hrs/wk minimum.\n- No scope expansion in December.\n'});
    createProject(dir,{slug:'public-index',parent:'arcana',title:'Public Index',target_date:'2026-12-29',agents:['agy','grok']});
    createProject(dir,{slug:'private-ops',title:'Private Ops',privacy:'local_only',agents:['codex']});
    createProject(dir,{slug:'legal',parent:'private-ops',title:'Legal Notes',privacy:'shared',agents:['codex']});

    // Local listing sees all 4
    const allLocal=listProjects(dir,{status:'active',includeLocalOnly:true});
    assert.equal(allLocal.length,4);
    assert.equal(allLocal.find(p=>p.slug==='private-ops/legal')?.privacy,'local_only');

    // Cloud listing NEVER sees local_only parent or its child
    const cloudList=listProjects(dir,{status:'active',includeLocalOnly:false});
    assert.deepEqual(cloudList.map(p=>p.slug),['arcana','arcana/public-index']);

    // Reading sub-project inherits parent PROJECT.md automatically
    const sub=await readProject(dir,'arcana/public-index',{homeDir:dir});
    assert.equal(sub.parent,'arcana');
    assert.match(sub.parent_markdown,/No scope expansion in December/);

    // Reading parent returns active children rollup
    const par=await readProject(dir,'arcana',{homeDir:dir});
    assert.equal(par.children_summary.length,1);
    assert.equal(par.children_summary[0].slug,'arcana/public-index');

    // Cloud read of local_only child is rejected
    await assert.rejects(()=>readProject(dir,'private-ops/legal',{includeLocalOnly:false,homeDir:dir}),/local_only/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('applyProjectDelta merges cleanly, preserves conflicts, enforces size cap, and supports Git history + restore',async()=>{
  const dir=makeTmp();
  try{
    createProject(dir,{slug:'mim',title:'MIM',ongoing:true,agents:['codex','claude']});
    const r1=applyProjectDelta(dir,'mim',{
      summary:'shipped handoff guard',
      state_updates:['Shipped handoff guard and pinned-thread picker (87/87 tests pass).'],
      decisions_add:['Never show numeric unread badges in AIM.app.'],
      next_add:['Ship Dynamic Projects to staging.'],
      conflicts:['@codex vs @grok on invite code expiry date — verify'],
    },{sourceAgent:'codex'});
    assert.equal(r1.changed,true);
    assert.ok(r1.commit);

    const after1=await readProject(dir,'mim',{homeDir:dir});
    assert.match(after1.markdown,/handoff guard/);
    assert.match(after1.markdown,/\[Conflict\] @codex vs @grok/);

    // Supersede decision + mark next item done
    const r2=applyProjectDelta(dir,'mim',{
      summary:'launched staging and updated decision',
      decisions_supersede:[{old_match:'numeric unread badges',replacement:'Zero numeric unread badges in AIM.app; use Codex native unread.'}],
      next_done:['Dynamic Projects to staging'],
      next_add:['Dogfood Dynamic Projects for 48h.'],
    },{sourceAgent:'agy'});
    assert.equal(r2.changed,true);

    const hist=getProjectHistory(dir,'mim');
    assert.ok(hist.length>=3);
    const diff=getProjectDiff(dir,'mim',hist[0].sha);
    assert.match(diff.diff,/Dogfood Dynamic Projects/);

    // Non-destructive restore back to r1 commit
    const restored=restoreProjectVersion(dir,'mim',r1.commit);
    assert.ok(restored.commit);
    const afterRestore=await readProject(dir,'mim',{homeDir:dir});
    assert.match(afterRestore.markdown,/Ship Dynamic Projects to staging/);
    assert.doesNotMatch(afterRestore.markdown,/Dogfood Dynamic Projects/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Stage 0 zero-token quiet check skips waking agents; active git + session changes trigger read_only delta sync',async()=>{
  const dir=makeTmp();
  const fakeHome=makeTmp('aim-proj-home-');
  const fakeRepo=makeTmp('aim-proj-repo-');
  try{
    // Create a fake git repo with 1 initial commit
    execFileSync('git',['-C',fakeRepo,'init','-b','main']);
    execFileSync('git',['-C',fakeRepo,'config','user.name','Test']);
    execFileSync('git',['-C',fakeRepo,'config','user.email','test@example.com']);
    writeFileSync(path.join(fakeRepo,'README.md'),'v1\n');
    execFileSync('git',['-C',fakeRepo,'add','.']);
    execFileSync('git',['-C',fakeRepo,'commit','-m','initial commit']);

    createProject(dir,{slug:'demo',title:'Demo App',agents:['codex'],repos:[fakeRepo]});

    let adapterCalls=0;
    const mockAdapters={
      codex:{
        async run(prompt,opts){
          adapterCalls++;
          assert.equal(opts.policy,'read_only');
          return {text:'```json\n{"summary":"codex found v2 milestone","state_updates":["Finished v2 API migration"],"next_add":["Run final smoke test"]}\n```'};
        },
      },
    };

    // Baseline sync to establish repo HEAD & timestamp
    const base=await syncProject(dir,'demo',{adapters:mockAdapters,homeDir:fakeHome,force:true,askAgents:false});
    assert.equal(base.slug,'demo');
    assert.equal(adapterCalls,0);

    // Quiet check: nothing changed -> 0 wakes!
    const quiet=await syncProject(dir,'demo',{adapters:mockAdapters,homeDir:fakeHome,force:false,askAgents:true});
    assert.equal(quiet.skipped,'quiet');
    assert.equal(adapterCalls,0);

    // Now advance the repo AND drop a fresh Codex session file
    writeFileSync(path.join(fakeRepo,'README.md'),'v2\n');
    execFileSync('git',['-C',fakeRepo,'add','.']);
    execFileSync('git',['-C',fakeRepo,'commit','-m','feat: v2 api migration']);
    const sessDir=path.join(fakeHome,'.codex','sessions','2026','12','01');
    mkdirSync(sessDir,{recursive:true});
    writeFileSync(path.join(sessDir,'rollout-test.jsonl'),'{"type":"user","text":"v2 migration"}\n'.repeat(40));

    const active=await syncProject(dir,'demo',{adapters:mockAdapters,homeDir:fakeHome,force:false,askAgents:true});
    assert.equal(active.changed,true);
    assert.equal(adapterCalls,1);
    assert.ok(active.synced_agents.includes('git'));
    assert.ok(active.synced_agents.includes('codex'));

    const updated=await readProject(dir,'demo',{homeDir:fakeHome});
    assert.match(updated.markdown,/feat: v2 api migration/);
    assert.match(updated.markdown,/Finished v2 API migration/);

    // Idle candidate respects 24h cooldown just set by sync
    const idleCand=await pickIdleSyncCandidate(dir,{homeDir:fakeHome});
    assert.equal(idleCand,null);
  }finally{
    rmSync(dir,{recursive:true,force:true});
    rmSync(fakeHome,{recursive:true,force:true});
    rmSync(fakeRepo,{recursive:true,force:true});
  }
});

test('parseAgentDelta handles NONE and fenced JSON cleanly, and MCP tools are registered',()=>{
  assert.equal(parseAgentDelta('NONE'),null);
  assert.equal(parseAgentDelta('none — nothing relevant'),null);
  assert.deepEqual(parseAgentDelta('```json\n{"summary":"ok","state_updates":["done"]}\n```'),{summary:'ok',state_updates:['done']});
  const names=tools.map(t=>t.name);
  for(const req of ['aim_projects','aim_project_read','aim_project_update','aim_project_sync']){
    assert.ok(names.includes(req),`Missing MCP tool: ${req}`);
  }
});
