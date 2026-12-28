// Health polls reuse `<cli> --version` while the CLI's executable, its package's top-level files, interpreter and
// environment are unchanged.
// An upgrade, a symlink retarget, a PATH change, a removed binary or interpreter, and a failed task still re-run it.
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,existsSync,rmSync,renameSync,symlinkSync,unlinkSync,realpathSync,openSync,writeSync,readSync,ftruncateSync,closeSync} from 'node:fs';import os from 'node:os';import path from 'node:path';
const T=mkdtempSync(path.join(os.tmpdir(),'aim-vercache-')),bin=path.join(T,'bin'),home=path.join(T,'home');
mkdirSync(bin);mkdirSync(home);
// Default: an npm global install, bin/claude -> lib/node_modules/<pkg>/cli.js.
const VLOG=path.join(T,'versions.log'),LLOG=path.join(T,'llm.log'),CLI=path.join(bin,'claude'),PKG=path.join(T,'lib','node_modules','fake-claude','cli.js'),SF=path.join(home,'canary-state.json');
// A native file is a copy of /usr/bin/true (a real Mach-O header). It is never run: its stand-in script runs instead.
// (A copy of a system binary is killed on launch, so a padded /bin/sh cannot act as a large `node` itself.)
const NATIVE=new Map(),onPath=(n,P=process.env.PATH)=>n.includes('/')?n:P.split(':').map(d=>path.join(d,n)).find(c=>existsSync(c));
const firstLine=f=>{const fd=openSync(f,'r'),b=Buffer.alloc(256),n=readSync(fd,b,0,256,0);closeSync(fd);return b.toString('latin1',0,n).split('\n')[0];};
// Never start a real agent CLI from a fallback install location.
const realExecFile=cp.execFile;
cp.execFile=function(file,...rest){
  const f=String(file);
  if(path.isAbsolute(f)&&!f.startsWith(T+path.sep)&&/^(claude|codex|opencode|agy)$/.test(path.basename(f)))file=path.join(T,'missing',path.basename(f));
  const P=(rest.find(x=>x&&typeof x==='object'&&!Array.isArray(x))?.env||process.env).PATH;
  try{
    const r=onPath(String(file),P);
    if(r&&NATIVE.has(realpathSync(r)))file=NATIVE.get(realpathSync(r));
    else if(r&&firstLine(r).startsWith('#!')){
      // The kernel runs `<interpreter> <script> <args>`. A native interpreter's stand-in gets exactly that.
      const [i,...a]=firstLine(r).slice(2).trim().split(/\s+/),n=path.basename(i)==='env'?onPath(a.find(x=>!x.startsWith('-')),P):i;
      if(n&&NATIVE.has(realpathSync(n))){file=NATIVE.get(realpathSync(n));if(Array.isArray(rest[0]))rest[0]=[r,...rest[0]];else rest.unshift([r]);}
    }
  }catch{}
  return realExecFile.call(this,file,...rest);
};
syncBuiltinESMExports();
// Installers replace the file, so write a new one and rename it over the old one.
// Default: an npm-style `#!/usr/bin/env node` script. The test's `node` on PATH is a 64 MiB native file whose stand-in
// runs the script with /bin/sh, like a real node runtime. `python3` is /bin/sh.
const rt=path.join(T,'rt');mkdirSync(rt);symlinkSync('/bin/sh',path.join(rt,'python3'));
// `delegate` models a shim or wrapper: the version comes from another file that changes while this one doesn't.
// `meta` models an entry that reads its version, and a health flag for real answers, from a JSON file in its package.
function install(file,ver,{shebang='#!/usr/bin/env node',failVersion=false,delegate=null,meta=null}={}){
  mkdirSync(path.dirname(file),{recursive:true});
  const readMeta=`echo "$(grep -o '"version":"[^"]*"' "${meta}" | cut -d'"' -f4) (Claude Code)"; exit 0`;
  writeFileSync(file+'.tmp',`${shebang}
if [ "$1" = "--version" ]; then echo v >> "${VLOG}"; ${failVersion?'echo "broken install" >&2; exit 1':meta?readMeta:delegate?`echo "$(cat "${delegate}") (Claude Code)"; exit 0`:`echo "${ver} (Claude Code)"; exit 0`}; fi
IN=$(cat); echo llm >> "${LLOG}"
if [ -f "${T}/deny" ]${meta?` || grep -q '"health":false' "${meta}"`:''}; then echo '{"is_error":true,"result":"Not logged in · Please run /login"}'; exit 1; fi
N=$(printf '%s' "$IN" | grep -o 'number [0-9]*' | head -1 | grep -o '[0-9]*')
echo "{\\"is_error\\":false,\\"result\\":\\"$N\\",\\"usage\\":{}}"
`,{mode:0o755});
  renameSync(file+'.tmp',file);
}
const relink=(target,link)=>{symlinkSync(target,link+'.tmp');renameSync(link+'.tmp',link);};
function pad(file,size){
  mkdirSync(path.dirname(file),{recursive:true});
  const img=readFileSync('/usr/bin/true'),fd=openSync(file+'.tmp','w',0o755);
  writeSync(fd,img);ftruncateSync(fd,Math.max(size,img.length));closeSync(fd);renameSync(file+'.tmp',file); // sparse padding
}
function native(file,size,delegate){pad(file,size);install(file+'.run',null,{delegate,shebang:'#!/bin/sh'});NATIVE.set(realpathSync(file),file+'.run');}
// A native `node`: its stand-in gets `<script> <args>`, as after `#!/usr/bin/env node`. The default body runs the script.
function nativeNode(file,size,body='exec /bin/sh "$@"'){pad(file,size);writeFileSync(file+'.run','#!/bin/sh\n'+body+'\n',{mode:0o755});NATIVE.set(realpathSync(file),file+'.run');}
const NODE=64*2**20;nativeNode(path.join(rt,'node'),NODE);
const lines=f=>existsSync(f)?readFileSync(f,'utf8').split('\n').filter(Boolean).length:0;
const versions=()=>lines(VLOG),llm=()=>lines(LLOG),saved=()=>JSON.parse(readFileSync(SF,'utf8')).claude;
const PATH0=bin+':'+rt+':/usr/bin:/bin';
Object.assign(process.env,{HOME:home,PATH:PATH0,AIM_HOME_DIR:home,AIM_AGENTS:'claude'});
for(const k of ['CLAUDE_CONFIG_DIR','AIM_AGENT_PREFIX','AIM_CANARY_EVERY_MS','ANTHROPIC_MODEL','AIM_CLAUDE_LEAN','AIM_VC_UNRELATED'])delete process.env[k];
let gen=0;const load=()=>import('../home/adapters.mjs?vc='+(++gen)); // fresh module = fresh process
const boot=async()=>(await load()).adapters.claude;
const failure=p=>p.then(()=>assert.fail('expected the health check to fail'),e=>e);
const TICK=10*60e3; // home/daemon.mjs AIM_CANARIES_MS default
test.beforeEach(()=>{rmSync(SF,{force:true});rmSync(path.join(T,'deny'),{force:true});process.env.PATH=PATH0;delete process.env.AIM_VC_UNRELATED;install(PKG,'2.1.0');relink(PKG,CLI);});
test.after(()=>rmSync(T,{recursive:true,force:true}));

test('a day of 10-minute polls runs --version once per canary interval and once per upgrade',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const ad=await boot(),v0=versions(),l0=llm(),keys=new Set();
  for(let i=0;i<144;i++){
    if(i===50)install(PKG,'2.2.0');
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
  install(PKG,'2.2.0');now+=TICK;
  assert.equal(await ad.health(),true);
  assert.equal(versions(),v+1);assert.notEqual(saved().key,k1);assert.equal(llm(),l+1,'the new version gets a real answer');
});

test('an npm-style symlink retarget is detected on the next poll',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const pkg=v=>path.join(T,'lib','node_modules','claude-'+v,'cli.js'),npm=path.join(T,'npm-bin'),link=path.join(npm,'claude');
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
  install(PKG,'2.1.0',{failVersion:true});
  const ad=await boot(),v=versions();
  const e1=await failure(ad.health());now+=TICK;
  const e2=await failure(ad.health());
  assert.equal(versions(),v+2,'the same broken file is run again on every poll');
  assert.match(e1.message,/broken install/);assert.equal(e1.message,e2.message);
  assert.equal(saved().ok,false);
  install(PKG,'2.1.0');now+=TICK;assert.equal(await ad.health(),true);
});

test('a script interpreter retarget is re-run and its removal fails like an uncached probe',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const interp=path.join(T,'interp','node'),a=path.join(T,'interp','node-a'),b=path.join(T,'interp','node-b');
  nativeNode(a,NODE);nativeNode(b,NODE);relink(a,interp);
  install(PKG,'2.1.0',{shebang:'#!'+interp});
  const ad=await boot();assert.equal(await ad.health(),true);
  const v=versions();
  now+=TICK;assert.equal(await ad.health(),true);assert.equal(versions(),v,'cached while the interpreter is unchanged');
  relink(b,interp);now+=TICK;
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
  const npm=path.join(T,'npm-global'),cli=path.join(T,'npm-lib','node_modules','fake','cli.js');
  install(cli,'4.0.0');mkdirSync(npm,{recursive:true});relink(cli,path.join(npm,'claude'));
  process.env.PATH=npm+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);const v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v,'no launch while the script and its node are unchanged');
});

test('a native CLI binary is cached between polls and a replaced one is re-run',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const dir=path.join(T,'native-cli'),ver=path.join(T,'native-version'),exe=path.join(dir,'claude');mkdirSync(dir,{recursive:true});
  writeFileSync(ver,'6.0.0');native(exe,64*2**20,ver);
  process.env.PATH=dir+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);const v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v,'no launch while the binary is unchanged');
  const k=saved().key;writeFileSync(ver,'6.1.0');native(exe,64*2**20,ver);now+=TICK;
  assert.equal(await ad.health(),true);assert.equal(versions(),v+1);assert.notEqual(saved().key,k);
});

// Shims and wrappers keep running --version on every poll, as before.
for(const [label,make] of [
  ['an asdf shim',d=>{const dir=path.join(home,'.asdf','shims');install(path.join(dir,'claude'),null,{delegate:d});return dir;}],
  ['a mise shim symlinked to a node script',d=>{const dir=path.join(home,'.local','share','mise','shims'),tgt=path.join(T,'mise-bin','mise');install(tgt,null,{delegate:d});mkdirSync(dir,{recursive:true});relink(tgt,path.join(dir,'claude'));return dir;}],
  ['a #!/bin/sh wrapper',d=>{const dir=path.join(T,'wrap-sh');install(path.join(dir,'claude'),null,{delegate:d,shebang:'#!/bin/sh'});return dir;}],
  ['a #!/usr/bin/env bash wrapper',d=>{const dir=path.join(T,'wrap-bash');install(path.join(dir,'claude'),null,{delegate:d,shebang:'#!/usr/bin/env bash'});return dir;}],
  ['a #!/usr/bin/env python3 wrapper',d=>{const dir=path.join(T,'wrap-py');install(path.join(dir,'claude'),null,{delegate:d,shebang:'#!/usr/bin/env python3'});return dir;}],
  ['a node wrapper outside node_modules',d=>{const dir=path.join(T,'wrap-node');install(path.join(dir,'claude'),null,{delegate:d});return dir;}],
  ['a small compiled launcher',d=>{const dir=path.join(T,'wrap-native');mkdirSync(dir,{recursive:true});native(path.join(dir,'claude'),0,d);return dir;}],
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

// The node that runs an npm entry decides what really starts. A shim, wrapper or small launcher named `node` can switch
// runtimes while the entry and the `node` file stay the same: never cached.
const RUNTIMES=path.join(T,'runtimes'),selector=sel=>`v=$(cat "${sel}"); exec "${RUNTIMES}/$v/bin/node" "$@"`;
const script=(file,text)=>{rmSync(path.dirname(file),{recursive:true,force:true});mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,text,{mode:0o755});return path.dirname(file);};
for(const [label,make] of [
  ['an asdf shim',sel=>script(path.join(home,'.asdf','shims','node'),'#!/usr/bin/env bash\n'+selector(sel)+'\n')],
  ['a shell wrapper in a local bin',sel=>script(path.join(T,'local-bin','node'),'#!/bin/sh\n'+selector(sel)+'\n')],
  ['a small compiled launcher',sel=>{const dir=path.join(T,'launcher-bin');nativeNode(path.join(dir,'node'),0,selector(sel));return dir;}],
])test(`an npm entry whose node is ${label} is never cached and a runtime switch is seen on the next poll`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  mkdirSync(path.join(RUNTIMES,'22','bin'),{recursive:true});relink('/bin/sh',path.join(RUNTIMES,'22','bin','node'));
  const sel=path.join(T,'node-selection');writeFileSync(sel,'22');
  process.env.PATH=make(sel)+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);const v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v+3,'one launch per poll');
  writeFileSync(sel,'99');now+=TICK; // selects a runtime that is not installed
  await failure(ad.health());
  writeFileSync(sel,'22');now+=TICK;assert.equal(await ad.health(),true);
});

test('an npm entry run by a full-size native node is cached; replacing or retargeting that node is seen on the next poll',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const dir=path.join(T,'node-bin'),link=path.join(dir,'node'),a=path.join(T,'node-a','node'),b=path.join(T,'node-b','node');
  nativeNode(a,NODE);nativeNode(b,NODE);mkdirSync(dir,{recursive:true});relink(a,link);
  process.env.PATH=dir+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);let v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v,'no launch while the entry and its node are unchanged');
  nativeNode(a,NODE,'echo "node: broken runtime" >&2; exit 1');now+=TICK; // a new file renamed over the old node
  await failure(ad.health());
  v=versions();relink(b,link);now+=TICK;
  assert.equal(await ad.health(),true);assert.equal(versions(),v+1,'the retargeted node is run');
  now+=TICK;assert.equal(await ad.health(),true);assert.equal(versions(),v+1,'and cached again');
});

test('an nvm node is cached and `nvm use` (a new PATH) is seen on the next poll',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const prefix=n=>path.join(home,'.nvm','versions','node',n,'bin');
  for(const [n,ver] of [['v20.0.0','7.0.0'],['v22.0.0','7.1.0']]){
    const cli=path.join(prefix(n),'..','lib','node_modules','fake-claude','cli.js');
    install(cli,ver);nativeNode(path.join(prefix(n),'node'),NODE);relink(cli,path.join(prefix(n),'claude'));
  }
  process.env.PATH=prefix('v20.0.0')+':'+PATH0;
  const ad=await boot();assert.equal(await ad.health(),true);const v=versions();
  for(let i=0;i<3;i++){now+=TICK;assert.equal(await ad.health(),true);}
  assert.equal(versions(),v,'no launch while the nvm node and entry are unchanged');
  const k=saved().key,l=llm();
  process.env.PATH=prefix('v22.0.0')+':'+PATH0;now+=TICK;
  assert.equal(await ad.health(),true);assert.equal(versions(),v+1);assert.notEqual(saved().key,k);assert.equal(llm(),l+1);
});

// An updater can rewrite package.json, or a sibling such as installed.json, and leave the entry file alone.
// The entry here reads its version and health from that file, like `require('./package.json')`.
const writeMeta=(f,v,{inPlace=false}={})=>{mkdirSync(path.dirname(f),{recursive:true});const s=typeof v==='string'?v:JSON.stringify(v);
  if(inPlace)writeFileSync(f,s);else{writeFileSync(f+'.tmp',s);renameSync(f+'.tmp',f);}};
function metaPkg(name,files,{entry='entry.cjs',meta='package.json'}={}){
  const root=path.join(T,'meta-lib','node_modules',...name.split('/')),npm=path.join(T,'meta-bin');
  rmSync(root,{recursive:true,force:true});
  for(const [f,v] of Object.entries(files))writeMeta(path.join(root,f),v);
  install(path.join(root,entry),null,{meta:path.join(root,meta)});
  mkdirSync(npm,{recursive:true});relink(path.join(root,entry),path.join(npm,'claude'));
  process.env.PATH=npm+':'+PATH0;return root;
}
const cachedFor=async(ad,polls,advance)=>{const v=versions();for(let i=0;i<polls;i++){advance();assert.equal(await ad.health(),true);}return versions()-v;};
for(const [label,meta,files] of [
  ['package.json',      'package.json',  {'package.json':{name:'example',version:'5.0.0',health:true}}],
  ['installed.json sibling','installed.json',{'package.json':{name:'example',version:'1.0.0'},'installed.json':{version:'5.0.0',health:true}}],
])test(`an npm entry's ${label} renamed over by an updater is seen on the next poll`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const root=metaPkg('@scope/example',files,{meta});
  const ad=await boot();assert.equal(await ad.health(),true);
  assert.equal(await cachedFor(ad,2,()=>{now+=TICK;}),0,'cached while the package is unchanged');
  const v=versions(),l=llm(),k=saved().key;writeMeta(path.join(root,meta),{...files[meta],version:'5.1.0',health:false});now+=TICK;
  assert.equal(await ad.health(),false,'the new version gets a real answer, and it fails');
  assert.equal(versions(),v+1);assert.equal(llm(),l+1);assert.notEqual(saved().key,k);
});

test('an in-place edit of package.json (new mtime, same size) is seen on the next poll',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const pj=v=>({name:'example',version:v,health:true});
  const root=metaPkg('example',{'package.json':pj('5.0.0')});
  const ad=await boot();assert.equal(await ad.health(),true);
  assert.equal(await cachedFor(ad,2,()=>{now+=TICK;}),0);
  const k=saved().key,v=versions();writeMeta(path.join(root,'package.json'),pj('5.0.1'),{inPlace:true});now+=TICK;
  assert.equal(await ad.health(),true);assert.equal(versions(),v+1);assert.notEqual(saved().key,k,'the new version is seen');
});

test('an unchanged package with nested files and a bin/ entry stays cached',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  metaPkg('example',{'package.json':{name:'example',version:'5.0.0',health:true},'README.md':'readme','LICENSE':'mit',
    'lib/a.js':'a','lib/b.js':'b','lib/deep/c.js':'c','node_modules/dep/package.json':'{}'},{entry:'bin/cli.js'});
  const ad=await boot();assert.equal(await ad.health(),true);
  assert.equal(await cachedFor(ad,5,()=>{now+=TICK;}),0,'no launch while the package is unchanged');
});

test(`a package with more than 64 top-level files is never cached`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const files={'package.json':{name:'example',version:'5.0.0',health:true}};
  for(let i=0;i<62;i++)files[`f${i}.js`]=String(i); // with entry.cjs: 64 files
  const root=metaPkg('example',files);
  const ad=await boot();assert.equal(await ad.health(),true);
  assert.equal(await cachedFor(ad,2,()=>{now+=TICK;}),0,'64 files: cached');
  writeMeta(path.join(root,'f62.js'),'62');
  assert.equal(await cachedFor(ad,3,()=>{now+=TICK;}),3,'65 files: one launch per poll');
});
