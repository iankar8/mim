// Run this script by absolute path from each checkout: node /path/to/bench/project-scan.mjs [projects] [files per agent] [runs]
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,utimesSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const {formatProjectMd,pickIdleSyncCandidate}=await import(pathToFileURL(path.resolve('home/projects.mjs')));
const [projects=20,files=1000,runs=5]=process.argv.slice(2).map(Number);
for(const n of [projects,files,runs])assert.ok(Number.isSafeInteger(n)&&n>=1);
const homeDir=mkdtempSync(path.join(os.tmpdir(),'mim-project-bench-'));
const roots=['.codex/sessions/2025/04/01','.claude/projects/example'];
const when=new Date('2025-01-01');
try{
  for(let i=0;i<projects;i++){
    const slug='project-'+i,dir=path.join(homeDir,'projects',slug);
    mkdirSync(dir,{recursive:true});
    const meta={slug,agents:['codex','claude'],updated_at:new Date(+when+i*1000).toISOString()};
    writeFileSync(path.join(dir,'PROJECT.md'),formatProjectMd(meta,'Example'));
    writeFileSync(path.join(dir,'sync-state.json'),'{}');
  }
  const old=new Date(+when-86400e3);
  for(const root of roots){
    mkdirSync(path.join(homeDir,root),{recursive:true});
    for(let i=0;i<files;i++){
      const file=path.join(homeDir,root,i+'.jsonl');
      writeFileSync(file,'x'.repeat(1024));
      utimesSync(file,old,old);
    }
  }
  const samples=[];
  for(let i=0;i<runs;i++){
    const cpu=process.cpuUsage(),start=performance.now();
    const candidate=await pickIdleSyncCandidate(homeDir,{homeDir});
    const elapsed=performance.now()-start,usage=process.cpuUsage(cpu);
    assert.equal(candidate,null);
    samples.push({wallMs:elapsed,cpuMs:(usage.user+usage.system)/1000});
  }
  const changed=new Date(+when+1000);
  utimesSync(path.join(homeDir,roots[0],'0.jsonl'),changed,changed);
  assert.deepEqual(await pickIdleSyncCandidate(homeDir,{homeDir}),{slug:'project-0',stale_sources:['codex:1 session']});
  console.log(JSON.stringify({projects,filesPerAgent:files,samples}));
}finally{rmSync(homeDir,{recursive:true,force:true});}
