import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {listProjects,readProject} from '../home/projects.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mim-project-scope-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'projects');
  function add(slug,privacy='shared',status='active'){
    const folder=path.join(root,slug);
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'PROJECT.md'),[
      '---','slug: wrong','parent: wrong','title: '+slug,'privacy: '+privacy,
      'status: '+status,'updated_at: 2026-11-21T00:00:00.000Z','---','## Summary','Test '+slug,
    ].join('\n'));
  }
  add('main');add('main/z');add('main/a');add('main/local','local_only');
  add('main/old','shared','archived');add('main/artifacts');add('mainland');
  add('private','local_only');add('private/child');
  add('past','shared','archived');add('past/child');add('orphan/child');
  fs.symlinkSync(path.join(root,'main'),path.join(root,'alias'),'dir');
  fs.symlinkSync(path.join(root,'mainland'),path.join(root,'main','alias'),'dir');
  return {dir,root};
}

test('scoped results retain exact slug matching, order, counts and inherited privacy',t=>{
  const {dir}=fixture(t);
  for(const status of ['active','archived','all']){
    for(const includeLocalOnly of [false,true]){
      const options={status,includeLocalOnly};
      const all=listProjects(dir,options);
      for(const parent of ['main','main/a','private','private/child','past','orphan','alias','main/alias',
        'main/artifacts','main/../a','/main','main/','MAIN','missing','',null,42]){
        const expected=all.filter(p=>!parent||p.parent===parent||p.slug===parent);
        assert.deepEqual(listProjects(dir,{...options,parent}),expected,String(parent));
      }
    }
  }
  const scoped=parent=>listProjects(dir,{parent}).map(p=>p.slug);
  assert.deepEqual(scoped('main'),['main','main/a','main/local','main/z']);
  assert.deepEqual(scoped('past'),['past/child']);
  assert.deepEqual(scoped('orphan'),['orphan/child']);
  assert.deepEqual(listProjects(dir,{parent:'private/child',includeLocalOnly:false}),[]);
});

test('project detail skips unrelated directories and metadata, including roots with a shared prefix',async t=>{
  const {dir,root}=fixture(t);
  const unrelated=[];
  for(const method of ['readFileSync','readdirSync']){
    const original=fs[method];
    t.mock.method(fs,method,(file,...args)=>{
      if(typeof file==='string'&&file.startsWith(root+path.sep)&&!file.startsWith(path.join(root,'main')+path.sep)&&file!==path.join(root,'main')){
        unrelated.push(file);
      }
      return original(file,...args);
    });
  }
  syncBuiltinESMExports();
  try{
    const result=await readProject(dir,'Main',{includeLocalOnly:false,homeDir:dir});
    assert.deepEqual(result.children_summary.map(c=>c.slug),['main/a','main/z']);
    assert.deepEqual(unrelated,[]);
  }finally{
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
