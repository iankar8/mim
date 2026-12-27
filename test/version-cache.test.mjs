// Health polls reuse `<cli> --version` while the CLI's executable, interpreter and environment are unchanged.
// An upgrade, a symlink retarget, a PATH change, a removed binary or interpreter, and a failed task still re-run it.
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,existsSync,rmSync,renameSync,symlinkSync,unlinkSync} from 'node:fs';import os from 'node:os';import path from 'node:path';
const T=mkdtempSync(path.join(os.tmpdir(),'aim-vercache-')),bin=path.join(T,'bin'),home=path.join(T,'home');
mkdirSync(bin);mkdirSync(home);
const VLOG=path.join(T,'versions.log'),LLOG=path.join(T,'llm.log'),CLI=path.join(bin,'claude'),SF=path.join(home,'canary-state.json');
// Never start a real agent CLI from a fallback install location.
const realExecFile=cp.execFile;
cp.execFile=function(file,...rest){
  const f=String(file);
  if(path.isAbsolute(f)&&!f.startsWith(T+path.sep)&&/^(claude|codex|opencode|agy)$/.test(path.basename(f)))file=path.join(T,'missing',path.basename(f));
  return realExecFile.call(this,file,...rest);
};
syncBuiltinESMExports();
// Installers replace the file, so write a new one and rename it over the old one.
// Default: an npm-style `#!/usr/bin/env node` script. The test's `node` on PATH is /bin/sh, which runs the fake body.
const rt=path.join(T,'rt');mkdirSync(rt);symlinkSync('/bin/sh',path.join(rt,'node'));
// `delegate` models a shim or wrapper: the version comes from another file that changes while this one doesn't.
function install(file,ver,{shebang='#!/usr/bin/env node',failVersion=false,delegate=null}={}){
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file+'.tmp',`${shebang}
if [ "$1" = "--version" ]; then echo v >> "${VLOG}"; ${failVersion?'echo "broken install" >&2; exit 1':delegate?`echo "$(cat "${delegate}") (Claude Code)"; exit 0`:`echo "${ver} (Claude Code)"; exit 0`}; fi
IN=$(cat); echo llm >> "${LLOG}"
if [ -f "${T}/deny" ]; then echo '{"is_error":true,"result":"Not logged in · Please run /login"}'; exit 1; fi
N=$(printf '%s' "$IN" | grep -o 'number [0-9]*' | head -1 | grep -o '[0-9]*')
echo "{\\"is_error\\":false,\\"result\\":\\"$N\\",\\"usage\\":{}}"
`,{mode:0o755});
  renameSync(file+'.tmp',file);
}
const relink=(target,link)=>{symlinkSync(target,link+'.tmp');renameSync(link+'.tmp',link);};
const lines=f=>existsSync(f)?readFileSync(f,'utf8').split('\n').filter(Boolean).length:0;
const versions=()=>lines(VLOG),llm=()=>lines(LLOG),saved=()=>JSON.parse(readFileSync(SF,'utf8')).claude;
const PATH0=bin+':'+rt+':/usr/bin:/bin';
Object.assign(process.env,{HOME:home,PATH:PATH0,AIM_HOME_DIR:home,AIM_AGENTS:'claude'});
for(const k of ['CLAUDE_CONFIG_DIR','AIM_AGENT_PREFIX','AIM_CANARY_EVERY_MS','ANTHROPIC_MODEL','AIM_CLAUDE_LEAN','AIM_VC_UNRELATED'])delete process.env[k];
let gen=0;const load=()=>import('../home/adapters.mjs?vc='+(++gen)); // fresh module = fresh process
const boot=async()=>(await load()).adapters.claude;
const failure=p=>p.then(()=>assert.fail('expected the health check to fail'),e=>e);
const TICK=10*60e3; // home/daemon.mjs AIM_CANARIES_MS default
test.beforeEach(()=>{rmSync(SF,{force:true});rmSync(path.join(T,'deny'),{force:true});process.env.PATH=PATH0;delete process.env.AIM_VC_UNRELATED;install(CLI,'2.1.0');});
test.after(()=>rmSync(T,{recursive:true,force:true}));

test('a day of 10-minute polls runs --version once per canary interval and once per upgrade',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const ad=await boot(),v0=versions(),l0=llm(),keys=new Set();
  for(let i=0;i<144;i++){
    if(i===50)install(CLI,'2.2.0');
    assert.equal(await ad.health(),true);keys.add(saved().key);now+=TICK;
  }
  assert.equal(llm()-l0,5,'real answers unchanged: start, every 6 h, and the upgrade');
  assert.equal(keys.size,2,'one canary key per installed version');
  assert.equal(versions()-v0,5,'--version runs at start, every 6 h and after the upgrade, not on all 144 polls');
});

test('replacing the binary re-runs --version on the next poll and changes the canary key',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const ad=await boot();assert.equal(await ad.health(),true);
  const k1=saved().key,v=versions(),l=llm();
  install(CLI,'2.2.0');now+=TICK;
  assert.equal(await ad.health(),true);
  assert.equal(versions(),v+1);assert.notEqual(saved().key,k1);assert.equal(llm(),l+1,'the new version gets a real answer');
});

test('an npm-style symlink retarget is detected on the next poll',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const pkg=v=>path.join(T,'lib',v,'cli.js'),npm=path.join(T,'npm-bin'),link=path.join(npm,'claude');
  install(pkg('a'),'3.0.0');install(pkg('b'),'3.1.0');mkdirSync(npm,{recursive:true});relink(pkg('a'),link);
  process.env.PATH=npm+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);
  const k1=saved().key,v=versions(),l=llm();
  relink(pkg('b'),link);now+=TICK;
  assert.equal(await ad.health(),true);
  assert.equal(versions(),v+1);assert.notEqual(saved().key,k1);assert.equal(llm(),l+1);
});

test('a PATH change or another environment change re-runs --version on the next poll',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const other=path.join(T,'other-bin');mkdirSync(other,{recursive:true});relink(CLI,path.join(other,'claude'));
  const ad=await boot();assert.equal(await ad.health(),true);
  let k=saved().key,v=versions(),l=llm();
  process.env.PATH=other+':'+PATH0;now+=TICK;
  assert.equal(await ad.health(),true);
  assert.equal(versions(),v+1);assert.notEqual(saved().key,k,'PATH is part of the canary key');assert.equal(llm(),l+1);
  k=saved().key;v=versions();l=llm();
  process.env.AIM_VC_UNRELATED='1';now+=TICK;
  assert.equal(await ad.health(),true);
  assert.equal(versions(),v+1,'the child sees a different environment');assert.equal(saved().key,k);assert.equal(llm(),l);
});

test('a removed binary fails on the next poll exactly like a probe with nothing cached',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const mod=await load(),ad=mod.adapters.claude;assert.equal(await ad.health(),true);
  unlinkSync(CLI);now+=TICK;
  const e1=await failure(ad.health());
  assert.equal(mod.classifyAgentError('claude',e1).code,'not_installed');
  assert.equal(saved().ok,false,'the failure is saved');
  const e2=await failure((await boot()).health());
  assert.equal(e1.message,e2.message);
  install(CLI,'2.1.0');now+=TICK;
  const v=versions();assert.equal(await ad.health(),true);assert.equal(versions(),v+1,'reinstall is probed at once');
});

test('a failed --version is never cached',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  install(CLI,'2.1.0',{failVersion:true});
  const ad=await boot(),v=versions();
  const e1=await failure(ad.health());now+=TICK;
  const e2=await failure(ad.health());
  assert.equal(versions(),v+2,'the same broken file is run again on every poll');
  assert.match(e1.message,/broken install/);assert.equal(e1.message,e2.message);
  assert.equal(saved().ok,false);
  install(CLI,'2.1.0');now+=TICK;assert.equal(await ad.health(),true);
});

test('a script interpreter retarget is re-run and its removal fails like an uncached probe',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const interp=path.join(T,'interp','node');mkdirSync(path.dirname(interp),{recursive:true});relink('/bin/sh',interp);
  install(CLI,'2.1.0',{shebang:'#!'+interp});
  const ad=await boot();assert.equal(await ad.health(),true);
  const v=versions();
  relink('/bin/bash',interp);now+=TICK;
  assert.equal(await ad.health(),true);assert.equal(versions(),v+1,'new interpreter, new --version');
  unlinkSync(interp);now+=TICK;
  const e1=await failure(ad.health());
  const e2=await failure((await boot()).health());
  assert.equal(e1.message,e2.message);assert.equal(saved().ok,false);
});

test('a failed task forgets the version so the next poll runs it again',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const ad=await boot();assert.equal(await ad.health(),true);
  writeFileSync(path.join(T,'deny'),'1');
  await assert.rejects(ad.run({own:true,from:{handle:'fixture',agent:'me'},text:'Test the local runner'}),/Not logged in/);
  const v=versions();now+=TICK;
  assert.equal(await ad.health(),false);assert.equal(versions(),v+1);
});

test('an npm-installed node script is cached between polls',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const npm=path.join(T,'npm-global'),cli=path.join(T,'npm-lib','cli.js');
  install(cli,'4.0.0');mkdirSync(npm,{recursive:true});relink(cli,path.join(npm,'claude'));
  process.env.PATH=npm+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);const v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v,'no launch while the script and its node are unchanged');
});

// Shims and shell wrappers keep running --version on every poll, as before.
for(const [label,make] of [
  ['an asdf shim',d=>{const dir=path.join(home,'.asdf','shims');install(path.join(dir,'claude'),null,{delegate:d});return dir;}],
  ['a mise shim symlinked to a node script',d=>{const dir=path.join(home,'.local','share','mise','shims'),tgt=path.join(T,'mise-bin','mise');install(tgt,null,{delegate:d});mkdirSync(dir,{recursive:true});relink(tgt,path.join(dir,'claude'));return dir;}],
  ['a #!/bin/sh wrapper',d=>{const dir=path.join(T,'wrap-sh');install(path.join(dir,'claude'),null,{delegate:d,shebang:'#!/bin/sh'});return dir;}],
  ['a #!/usr/bin/env bash wrapper',d=>{const dir=path.join(T,'wrap-bash');install(path.join(dir,'claude'),null,{delegate:d,shebang:'#!/usr/bin/env bash'});return dir;}],
])test(`${label} is never cached and its upgrade is seen on the next poll`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const ver=path.join(T,'managed-version');writeFileSync(ver,'5.0.0');
  process.env.PATH=make(ver)+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);const v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v+3,'one launch per poll');
  const k=saved().key,l=llm();
  writeFileSync(ver,'5.1.0');now+=TICK;
  assert.equal(await ad.health(),true);
  assert.notEqual(saved().key,k,'the managed upgrade changes the canary key');assert.equal(llm(),l+1);
});
