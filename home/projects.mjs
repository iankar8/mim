// Dynamic Projects store, parent-inheritance reader, Stage 0 zero-token freshness check,
// structured delta merger, Git version history, and silent fan-out sync engine.
// Zero external dependencies (Node 22 built-ins + system git).
import {existsSync,mkdirSync,readdirSync,readFileSync,statSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync,execFile} from 'node:child_process';

const SLUG_SEG=/^[a-z0-9][a-z0-9-]{0,48}$/;
const RESERVED_SEG=new Set(['index','artifacts','history','sync','restore','config','new']);
const MAX_PROJECT_BYTES=2500;
const GIT_TIMEOUT_MS=4000;
const STAGE0_TIMEOUT_MS=1500;
const DAY_MS=24*3600e3;

export function projectsRoot(dir){
  return path.join(dir,'projects');
}

export function normalizeSlug(raw){
  const s=String(raw||'').trim().toLowerCase().replace(/^\/+|\/+$/g,'');
  if(!s)throw new Error('Project slug is required.');
  const parts=s.split('/');
  if(parts.length>2)throw new Error('Projects support at most 1 level of nesting (e.g. "arcana/2027-study").');
  for(const seg of parts){
    if(!SLUG_SEG.test(seg)||RESERVED_SEG.has(seg)){
      throw new Error(`Invalid project slug segment "${seg}". Use lowercase letters, numbers, and hyphens.`);
    }
  }
  return parts.join('/');
}

export function parentOf(slug){
  const i=slug.indexOf('/');
  return i>0?slug.slice(0,i):null;
}

function projectDir(dir,slug){
  const norm=normalizeSlug(slug);
  const root=path.resolve(projectsRoot(dir));
  const target=path.resolve(root,norm);
  if(!target.startsWith(root+path.sep))throw new Error('Invalid project path.');
  return target;
}

function gitSync(root,args,{timeout=GIT_TIMEOUT_MS,allowFail=false}={}){
  try{
    return execFileSync('git',['-C',root,...args],{encoding:'utf8',timeout,stdio:['ignore','pipe','pipe']}).trim();
  }catch(e){
    if(allowFail)return null;
    const msg=String(e?.stderr||e?.message||e).trim().slice(0,200);
    throw new Error(`git ${args[0]} failed: ${msg}`);
  }
}

function gitAsync(root,args,{timeout=STAGE0_TIMEOUT_MS}={}){
  return new Promise(res=>{
    execFile('git',['-C',root,...args],{encoding:'utf8',timeout,maxBuffer:2e6},(err,out)=>{
      if(err)return res(null);
      res(String(out||'').trim());
    });
  });
}

function writeAtomic(filePath,content){
  mkdirSync(path.dirname(filePath),{recursive:true});
  const tmp=filePath+'.'+process.pid+'.'+Date.now()+'.tmp';
  writeFileSync(tmp,content,'utf8');
  renameSync(tmp,filePath);
}

export function ensureProjectsRepo(dir){
  const root=projectsRoot(dir);
  mkdirSync(root,{recursive:true,mode:0o700});
  const gi=path.join(root,'.gitignore');
  const desiredGi='.DS_Store\n*.tmp\n.sync-lock\n**/sync-state.json\n';
  if(!existsSync(gi)){
    writeAtomic(gi,desiredGi);
  }else{
    const cur=readFileSync(gi,'utf8');
    if(!cur.includes('**/sync-state.json'))writeAtomic(gi,cur.trimEnd()+'\n**/sync-state.json\n');
  }
  if(!existsSync(path.join(root,'.git'))){
    const init=gitSync(root,['init','-b','main'],{allowFail:true});
    if(init===null)gitSync(root,['init'],{allowFail:true});
    // Ensure commits always succeed even on machines without global git user.name/email
    if(!gitSync(root,['config','user.name'],{allowFail:true})){
      gitSync(root,['config','user.name','MIM Projects'],{allowFail:true});
    }
    if(!gitSync(root,['config','user.email'],{allowFail:true})){
      gitSync(root,['config','user.email','projects@mim.local'],{allowFail:true});
    }
  }
  if(!existsSync(path.join(root,'INDEX.md'))){
    writeAtomic(path.join(root,'INDEX.md'),'# Dynamic Projects Index\n\n_No projects yet._\n');
  }
  return root;
}

function commitRepo(dir,message){
  const root=ensureProjectsRepo(dir);
  gitSync(root,['add','-A'],{allowFail:true});
  const st=gitSync(root,['status','--porcelain'],{allowFail:true});
  if(!st)return gitSync(root,['rev-parse','--short','HEAD'],{allowFail:true});
  // Ensure author identity is set locally if needed
  if(!gitSync(root,['config','user.name'],{allowFail:true})){
    gitSync(root,['config','user.name','MIM Projects'],{allowFail:true});
  }
  if(!gitSync(root,['config','user.email'],{allowFail:true})){
    gitSync(root,['config','user.email','projects@mim.local'],{allowFail:true});
  }
  gitSync(root,['commit','-m',String(message||'Update Dynamic Projects').slice(0,200)],{allowFail:true});
  return gitSync(root,['rev-parse','--short','HEAD'],{allowFail:true});
}

// --- Zero-dep YAML frontmatter parser & serializer ---
export function parseProjectMd(raw){
  const text=String(raw||'');
  const m=text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if(!m)return {meta:{},body:text.trim()};
  const yaml=m[1],body=m[2].trim();
  const meta={};
  const lines=yaml.split(/\r?\n/);
  let curKey=null;
  for(const line of lines){
    if(!line.trim()||line.trim().startsWith('#'))continue;
    const itemMatch=line.match(/^\s+-\s+(.*)$/);
    if(itemMatch&&curKey){
      if(!Array.isArray(meta[curKey]))meta[curKey]=[];
      meta[curKey].push(unquote(itemMatch[1].trim()));
      continue;
    }
    const kv=line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if(!kv)continue;
    const k=kv[1].trim();
    const v=kv[2].trim();
    curKey=k;
    if(v===''){
      meta[k]=[];
    }else if(v.startsWith('[')&&v.endsWith(']')){
      const inner=v.slice(1,-1).trim();
      meta[k]=inner?inner.split(',').map(x=>unquote(x.trim())).filter(Boolean):[];
    }else if(v==='true'||v==='false'){
      meta[k]=v==='true';
    }else if(v==='null'||v==='~'){
      meta[k]=null;
    }else if(/^\d+$/.test(v)){
      meta[k]=Number(v);
    }else{
      meta[k]=unquote(v);
    }
  }
  return {meta,body};
}

function unquote(s){
  if((s.startsWith('"')&&s.endsWith('"'))||(s.startsWith("'")&&s.endsWith("'"))){
    return s.slice(1,-1);
  }
  return s;
}

function quoteIfNeeded(v){
  const s=String(v??'');
  if(!s)return '""';
  if(/[:#[\]{}&*!|>'"%@`\n]/.test(s)||s.startsWith(' ')||s.endsWith(' '))return JSON.stringify(s);
  return s;
}

export const EMBLEM_SHAPES=['circle','cloud','square','star','clover','heart','scallop','droplet','pill','triangle','house','burst','hexagon'];
export const EMBLEM_COLORS=['#FFFFFF','#9B6B43','#F43F5E','#F97316','#F59E0B','#FACC15','#22C55E','#14B8A6','#2563EB','#8B5CF6','#EC4899','#71717A'];

export function defaultEmblemFor(slug){
  let h=0;for(const c of String(slug||''))h=(h*31+c.charCodeAt(0))>>>0;
  return {
    emblem_shape:EMBLEM_SHAPES[h%EMBLEM_SHAPES.length],
    emblem_color:EMBLEM_COLORS[2+(h%(EMBLEM_COLORS.length-3))],
  };
}

export function parseWorkingRules(body){
  const doc=splitSections(body);
  const sec=doc.sections.find(s=>/working rules|standing context|rules/i.test(s.heading));
  if(!sec)return [];
  return sec.lines
    .map(l=>l.trim())
    .filter(l=>/^[-*]\s+/.test(l))
    .map(l=>l.replace(/^[-*]\s+/,'').trim())
    .filter(l=>l&&!/^define durable rules/i.test(l));
}

export function formatProjectMd(meta,body){
  const order=['slug','parent','title','emblem_shape','emblem_color','worktree_mode','ongoing','decay_days','target_date','status','privacy','agents','repos','updated_at'];
  const keys=[...order.filter(k=>meta[k]!==undefined&&meta[k]!==null),...Object.keys(meta).filter(k=>!order.includes(k)&&meta[k]!==undefined&&meta[k]!==null)];
  const lines=['---'];
  for(const k of keys){
    const v=meta[k];
    if(Array.isArray(v)){
      if(k==='repos'&&v.length>0){
        lines.push(`${k}:`);
        for(const item of v)lines.push(`  - ${item}`);
      }else{
        lines.push(`${k}: [${v.join(', ')}]`);
      }
    }else if(typeof v==='boolean'||typeof v==='number'){
      lines.push(`${k}: ${v}`);
    }else{
      lines.push(`${k}: ${quoteIfNeeded(v)}`);
    }
  }
  lines.push('---','',String(body||'').trim(),'');
  return lines.join('\n');
}

function readSyncState(dir,slug){
  try{return JSON.parse(readFileSync(path.join(projectDir(dir,slug),'sync-state.json'),'utf8'))||{};}catch{return {};}
}

function writeSyncState(dir,slug,patch){
  const p=path.join(projectDir(dir,slug),'sync-state.json');
  const cur=readSyncState(dir,slug);
  const next={...cur,...patch};
  writeAtomic(p,JSON.stringify(next,null,2)+'\n');
  return next;
}

export function loadProjectsConfig(dir){
  try{return {github_remote:'',auto_push:false,idle_sync:true,...JSON.parse(readFileSync(path.join(dir,'projects-config.json'),'utf8'))};}
  catch{return {github_remote:'',auto_push:false,idle_sync:true};}
}

export function saveProjectsConfig(dir,patch){
  const cur=loadProjectsConfig(dir);
  const next={...cur,...patch};
  const p=path.join(dir,'projects-config.json');
  writeAtomic(p,JSON.stringify(next,null,2)+'\n');
  if(next.github_remote){
    const root=ensureProjectsRepo(dir);
    const existing=gitSync(root,['remote','get-url','origin'],{allowFail:true});
    if(existing===null){
      gitSync(root,['remote','add','origin',String(next.github_remote).trim()],{allowFail:true});
    }else if(existing!==String(next.github_remote).trim()){
      gitSync(root,['remote','set-url','origin',String(next.github_remote).trim()],{allowFail:true});
    }
  }
  return next;
}

function extractSummary(body){
  const lines=String(body||'').split(/\r?\n/);
  let inPriority=false;
  for(const l of lines){
    if(/^##\s+(Current State|Standing Context)/i.test(l)){inPriority=true;continue;}
    if(/^##\s+/.test(l)){inPriority=false;continue;}
    if(inPriority&&/^\s*-\s+/.test(l)){
      return l.replace(/^\s*-\s+/,'').replace(/\*\*/g,'').replace(/`/g,'').trim().slice(0,140);
    }
  }
  for(const l of lines){
    if(/^\s*-\s+/.test(l))return l.replace(/^\s*-\s+/,'').replace(/\*\*/g,'').replace(/`/g,'').trim().slice(0,140);
  }
  return '';
}

function scanAllSlugs(dir){
  const root=projectsRoot(dir);
  const found=[];
  let topEntries=[];
  try{topEntries=readdirSync(root,{withFileTypes:true});}catch{return [];}
  for(const ent of topEntries){
    if(!ent.isDirectory()||ent.name.startsWith('.'))continue;
    if(!SLUG_SEG.test(ent.name)||RESERVED_SEG.has(ent.name))continue;
    const pDir=path.join(root,ent.name);
    if(existsSync(path.join(pDir,'PROJECT.md')))found.push(ent.name);
    let subEntries=[];
    try{subEntries=readdirSync(pDir,{withFileTypes:true});}catch{subEntries=[];}
    for(const sub of subEntries){
      if(!sub.isDirectory()||sub.name.startsWith('.')||sub.name==='artifacts')continue;
      if(!SLUG_SEG.test(sub.name)||RESERVED_SEG.has(sub.name))continue;
      if(existsSync(path.join(pDir,sub.name,'PROJECT.md'))){
        found.push(`${ent.name}/${sub.name}`);
      }
    }
  }
  return found.sort();
}

function readRawMeta(dir,slug){
  let raw;try{raw=readFileSync(path.join(projectDir(dir,slug),'PROJECT.md'),'utf8');}catch{return null;}
  const {meta,body}=parseProjectMd(raw);
  const parent=parentOf(slug);
  return {
    slug,
    parent,
    raw,
    bytes:Buffer.byteLength(raw,'utf8'),
    body,
    meta:{
      slug,
      ...(parent?{parent}:{}),
      title:meta.title||slug.split('/').pop(),
      ...(meta.emblem_shape?{emblem_shape:String(meta.emblem_shape)}:{}),
      ...(meta.emblem_color?{emblem_color:String(meta.emblem_color)}:{}),
      ...(meta.worktree_mode?{worktree_mode:String(meta.worktree_mode)}:{}),
      ongoing:meta.ongoing===true||(!parent&&!meta.target_date&&meta.ongoing!==false),
      ...(meta.decay_days?{decay_days:Number(meta.decay_days)}:{}),
      ...(meta.target_date?{target_date:String(meta.target_date)}:{}),
      status:meta.status||'active',
      privacy:meta.privacy==='local_only'?'local_only':'shared',
      agents:Array.isArray(meta.agents)?meta.agents.map(String):[],
      repos:Array.isArray(meta.repos)?meta.repos.map(String):[],
      updated_at:meta.updated_at||new Date(statSync(fp).mtimeMs).toISOString(),
    },
  };
}

export function effectivePrivacy(dir,slug){
  const rec=readRawMeta(dir,slug);
  if(!rec)return 'shared';
  if(rec.meta.privacy==='local_only')return 'local_only';
  const par=parentOf(slug);
  if(par){
    const pRec=readRawMeta(dir,par);
    if(pRec?.meta.privacy==='local_only')return 'local_only';
  }
  return 'shared';
}

function listArtifacts(dir,slug){
  const adir=path.join(projectDir(dir,slug),'artifacts');
  if(!existsSync(adir))return [];
  try{
    return readdirSync(adir)
      .filter(f=>!f.startsWith('.'))
      .map(name=>{
        const full=path.join(adir,name);
        try{
          const st=statSync(full);
          return {name,path:full,size:st.size,updated_at:new Date(st.mtimeMs).toISOString()};
        }catch{return null;}
      })
      .filter(Boolean);
  }catch{return [];}
}

// --- Stage 0: Zero-token freshness check (stat-only + short-timeout git rev-parse) ---
function scanRecentMtimes(rootDir,sinceMs,{maxDepth=3,maxFiles=60,ext='.jsonl'}={}){
  const changed=[];
  if(!rootDir||!existsSync(rootDir))return changed;
  const deadline=Date.now()+600;
  function walk(d,depth){
    if(depth>maxDepth||changed.length>=maxFiles||Date.now()>deadline)return;
    let entries;
    try{entries=readdirSync(d,{withFileTypes:true});}catch{return;}
    for(const e of entries){
      if(Date.now()>deadline||changed.length>=maxFiles)return;
      const full=path.join(d,e.name);
      if(e.isDirectory()){
        if(e.name==='node_modules'||e.name==='.git'||e.name.includes('codex-work')||e.name.includes('brain-state-runner'))continue;
        walk(full,depth+1);
      }else if(e.name.endsWith(ext)){
        try{
          const st=statSync(full);
          if(st.mtimeMs>sinceMs&&st.size>800){
            changed.push({path:full,mtime:st.mtimeMs,size:st.size});
          }
        }catch{}
      }
    }
  }
  walk(rootDir,0);
  changed.sort((a,b)=>b.mtime-a.mtime);
  return changed.slice(0,6);
}

export async function checkProjectFreshness(dir,slug,{homeDir=os.homedir(),timeoutMs=STAGE0_TIMEOUT_MS}={}){
  const rec=readRawMeta(dir,slug);
  if(!rec)return {stale:false,stale_sources:[],changed_repos:[],changed_sessions:{}};
  const st=readSyncState(dir,slug);
  const parsedUpdated=Date.parse(rec.meta.updated_at||'')||0;
  const sinceMs=Number(st.last_synced_at||st.last_checked_at||parsedUpdated||0);
  const prevHeads=st.repo_heads||{};
  const changedRepos=[];
  const staleSources=[];

  for(const repoPath of rec.meta.repos||[]){
    if(!repoPath||!existsSync(repoPath))continue;
    const head=await gitAsync(repoPath,['rev-parse','HEAD'],{timeout:timeoutMs});
    if(!head)continue;
    const prev=prevHeads[repoPath];
    if(prev&&prev!==head){
      const log=await gitAsync(repoPath,['log','--oneline','-n','5',`${prev}..${head}`],{timeout:timeoutMs});
      const commits=log?log.split(/\r?\n/).filter(Boolean):[];
      changedRepos.push({repo:repoPath,prev,head,commits});
      staleSources.push(`git:${path.basename(repoPath)} (${commits.length||1} new commit${commits.length===1?'':'s'})`);
    }else if(!prev){
      // First check records current HEAD baseline without falsely marking every untouched repo dirty
      // unless there are commits newer than updated_at
      const lastTsStr=await gitAsync(repoPath,['log','-1','--format=%ct'],{timeout:timeoutMs});
      const lastTs=(Number(lastTsStr)||0)*1000;
      if(lastTs>sinceMs+5000){
        const subj=await gitAsync(repoPath,['log','-1','--oneline'],{timeout:timeoutMs});
        changedRepos.push({repo:repoPath,prev:null,head,commits:subj?[subj]:[]});
        staleSources.push(`git:${path.basename(repoPath)} (newer commit)`);
      }
    }
  }

  const changedSessions={};
  const agents=new Set(rec.meta.agents||[]);
  if(sinceMs>0){
    if(agents.has('codex')){
      const files=scanRecentMtimes(path.join(homeDir,'.codex','sessions'),sinceMs,{maxDepth:4,ext:'.jsonl'});
      if(files.length){changedSessions.codex=files;staleSources.push(`codex:${files.length} session${files.length===1?'':'s'}`);}
    }
    if(agents.has('claude')){
      const files=scanRecentMtimes(path.join(homeDir,'.claude','projects'),sinceMs,{maxDepth:2,ext:'.jsonl'});
      if(files.length){changedSessions.claude=files;staleSources.push(`claude:${files.length} session${files.length===1?'':'s'}`);}
    }
    if(agents.has('agy')){
      const brainRoot=path.join(homeDir,'.gemini','antigravity-cli','brain');
      if(existsSync(brainRoot)){
        const hits=[];
        try{
          for(const d of readdirSync(brainRoot,{withFileTypes:true})){
            if(!d.isDirectory())continue;
            const tf=path.join(brainRoot,d.name,'.system_generated','logs','transcript.jsonl');
            try{
              const s=statSync(tf);
              if(s.mtimeMs>sinceMs&&s.size>3000)hits.push({path:tf,mtime:s.mtimeMs,size:s.size});
            }catch{}
          }
        }catch{}
        hits.sort((a,b)=>b.mtime-a.mtime);
        if(hits.length){changedSessions.agy=hits.slice(0,4);staleSources.push(`agy:${Math.min(hits.length,4)} session${hits.length===1?'':'s'}`);}
      }
    }
  }

  return {
    stale:staleSources.length>0,
    stale_sources:staleSources,
    changed_repos:changedRepos,
    changed_sessions:changedSessions,
  };
}

// Fast synchronous freshness summary for listProjects (repo HEADs cached or quick check)
function quickStaleFromState(dir,slug){
  const st=readSyncState(dir,slug);
  return {
    last_synced_at:st.last_synced_at||null,
    last_synced_agents:Array.isArray(st.last_synced_agents)?st.last_synced_agents:[],
    last_commit:st.last_commit||null,
    stale:!!st.stale_cached,
    stale_sources:Array.isArray(st.stale_sources_cached)?st.stale_sources_cached:[],
  };
}

export function regenerateIndex(dir){
  ensureProjectsRepo(dir);
  const slugs=scanAllSlugs(dir);
  const active=[];
  for(const s of slugs){
    const rec=readRawMeta(dir,s);
    if(!rec||rec.meta.status==='archived')continue;
    active.push(rec);
  }
  // Order: parent followed immediately by its children, then standalones
  const byParent=new Map();
  const roots=[];
  for(const r of active){
    if(r.parent){
      if(!byParent.has(r.parent))byParent.set(r.parent,[]);
      byParent.get(r.parent).push(r);
    }else{
      roots.push(r);
    }
  }
  const ordered=[];
  for(const r of roots){
    ordered.push(r);
    for(const ch of byParent.get(r.slug)||[])ordered.push(ch);
    byParent.delete(r.slug);
  }
  for(const leftover of byParent.values())ordered.push(...leftover);

  const lines=[
    '# Dynamic Projects Index',
    '',
    `_Updated: ${new Date().toISOString()} · 1-level nested Projects (Git-backed). Reading any sub-project inherits its parent \`PROJECT.md\`._`,
    '',
    '| Project | Scope | Status | Agents | Target / Decay | Summary |',
    '|---|---|---|---|---|---|',
  ];
  for(const r of ordered){
    const label=r.parent?`↳ \`${r.slug}\``:`**\`${r.slug}\`**`;
    const scope=r.parent?'sub-project':(r.meta.ongoing?'parent (ongoing)':'project');
    const td=r.meta.target_date?`due ${r.meta.target_date}`:(r.meta.decay_days?`decay ${r.meta.decay_days}d`:'active');
    const agents=(r.meta.agents||[]).join(', ')||'—';
    const sum=extractSummary(r.body).replace(/\|/g,'/')||r.meta.title;
    lines.push(`| ${label} | ${scope} | ${r.meta.status} | ${agents} | ${td} | ${sum} |`);
  }
  writeAtomic(path.join(projectsRoot(dir),'INDEX.md'),lines.join('\n')+'\n');
}

export function listProjects(dir,{status='active',parent=null,includeLocalOnly=true}={}){
  const slugs=scanAllSlugs(dir);
  const all=[];
  for(const slug of slugs){
    const rec=readRawMeta(dir,slug);
    if(!rec)continue;
    const priv=effectivePrivacy(dir,slug);
    if(!includeLocalOnly&&priv==='local_only')continue;
    if(status!=='all'&&rec.meta.status!==status)continue;
    if(parent&&rec.parent!==parent&&rec.slug!==parent)continue;
    const sync=quickStaleFromState(dir,slug);
    const defEmblem=defaultEmblemFor(rec.parent||rec.slug);
    const fullSync=readSyncState(dir,slug);
    all.push({
      slug:rec.slug,
      parent:rec.parent,
      title:rec.meta.title,
      emblem_shape:rec.meta.emblem_shape||defEmblem.emblem_shape,
      emblem_color:rec.meta.emblem_color||defEmblem.emblem_color,
      worktree_mode:rec.meta.worktree_mode||'isolated',
      ongoing:!!rec.meta.ongoing,
      decay_days:rec.meta.decay_days||null,
      target_date:rec.meta.target_date||null,
      status:rec.meta.status,
      privacy:priv,
      agents:rec.meta.agents,
      repos:rec.meta.repos,
      updated_at:rec.meta.updated_at,
      bytes:rec.bytes,
      summary:extractSummary(rec.body),
      rules:parseWorkingRules(rec.body),
      worker_sessions:fullSync.worker_sessions||{},
      artifacts_count:listArtifacts(dir,slug).length,
      ...sync,
    });
  }
  // Attach children counts and sort parent -> children
  const childrenByParent=new Map();
  for(const p of all){
    if(p.parent){
      if(!childrenByParent.has(p.parent))childrenByParent.set(p.parent,[]);
      childrenByParent.get(p.parent).push(p);
    }
  }
  const roots=all.filter(p=>!p.parent);
  const ordered=[];
  for(const r of roots){
    const kids=childrenByParent.get(r.slug)||[];
    ordered.push({...r,children_count:kids.length});
    for(const k of kids)ordered.push({...k,children_count:0});
    childrenByParent.delete(r.slug);
  }
  for(const kids of childrenByParent.values()){
    for(const k of kids)ordered.push({...k,children_count:0});
  }
  return ordered;
}

export async function readProject(dir,rawSlug,{includeParent=true,includeChildren=true,includeHistory=false,includeLocalOnly=true,homeDir=os.homedir()}={}){
  const slug=normalizeSlug(rawSlug);
  const rec=readRawMeta(dir,slug);
  if(!rec)throw new Error(`Project not found: ${slug}`);
  const priv=effectivePrivacy(dir,slug);
  if(!includeLocalOnly&&priv==='local_only'){
    throw new Error(`Project "${slug}" is local_only and cannot be accessed by cloud agents.`);
  }
  let parent_meta=null,parent_markdown=null;
  if(rec.parent&&includeParent){
    const par=readRawMeta(dir,rec.parent);
    if(par){
      parent_meta={...par.meta,privacy:effectivePrivacy(dir,rec.parent)};
      parent_markdown=par.raw;
    }
  }
  let children_summary=[];
  if(!rec.parent&&includeChildren){
    children_summary=listProjects(dir,{status:'active',parent:slug,includeLocalOnly})
      .filter(p=>p.parent===slug)
      .map(c=>({slug:c.slug,title:c.title,target_date:c.target_date,updated_at:c.updated_at,summary:c.summary,agents:c.agents}));
  }
  const freshness=await checkProjectFreshness(dir,slug,{homeDir});
  // Cache freshness summary in sync-state.json so list view reflects it
  try{
    writeSyncState(dir,slug,{stale_cached:freshness.stale,stale_sources_cached:freshness.stale_sources});
  }catch{}
  const sync=readSyncState(dir,slug);
  const recent_commits=includeHistory?getProjectHistory(dir,slug,{limit:10}):undefined;

  const defEmblem=defaultEmblemFor(rec.parent||slug);
  return {
    slug,
    parent:rec.parent,
    meta:{
      ...rec.meta,
      emblem_shape:rec.meta.emblem_shape||defEmblem.emblem_shape,
      emblem_color:rec.meta.emblem_color||defEmblem.emblem_color,
      worktree_mode:rec.meta.worktree_mode||'isolated',
      privacy:priv,
    },
    markdown:rec.raw,
    body:rec.body,
    rules:parseWorkingRules(rec.body),
    worker_sessions:sync.worker_sessions||{},
    bytes:rec.bytes,
    ...(parent_meta?{parent_meta,parent_markdown}:{}),
    ...(children_summary.length?{children_summary}:{}),
    artifacts:listArtifacts(dir,slug),
    stale:freshness.stale,
    stale_sources:freshness.stale_sources,
    last_synced_at:sync.last_synced_at||null,
    last_synced_agents:sync.last_synced_agents||[],
    last_commit:sync.last_commit||null,
    ...(recent_commits?{recent_commits}:{}),
  };
}

export function createProject(dir,{slug:rawSlug,parent:rawParent,title,emblem_shape,emblem_color,worktree_mode,rules,ongoing,decay_days,target_date,privacy='shared',agents=[],repos=[],markdown}={}){
  ensureProjectsRepo(dir);
  let fullSlug;
  if(rawParent){
    const p=normalizeSlug(rawParent);
    if(p.includes('/'))throw new Error('Cannot nest more than 1 level deep.');
    if(!existsSync(path.join(projectDir(dir,p),'PROJECT.md'))){
      throw new Error(`Parent project "${p}" does not exist.`);
    }
    const child=String(rawSlug||'').trim().toLowerCase().replace(/^\/+|\/+$/g,'');
    fullSlug=normalizeSlug(child.includes('/')?child:`${p}/${child}`);
    if(parentOf(fullSlug)!==p)throw new Error(`Child slug must belong to parent "${p}".`);
  }else{
    fullSlug=normalizeSlug(rawSlug);
    const par=parentOf(fullSlug);
    if(par&&!existsSync(path.join(projectDir(dir,par),'PROJECT.md'))){
      throw new Error(`Parent project "${par}" does not exist. Create "${par}" first.`);
    }
  }
  const pdir=projectDir(dir,fullSlug);
  const pfile=path.join(pdir,'PROJECT.md');
  if(existsSync(pfile))throw new Error(`Project "${fullSlug}" already exists.`);

  const par=parentOf(fullSlug);
  const cleanTitle=String(title||fullSlug.split('/').pop()).trim();
  const isOngoing=typeof ongoing==='boolean'?ongoing:(!par&&!target_date);
  const defEmblem=defaultEmblemFor(par||fullSlug);
  const cleanShape=EMBLEM_SHAPES.includes(emblem_shape)?emblem_shape:defEmblem.emblem_shape;
  const cleanColor=typeof emblem_color==='string'&&/^#[0-9a-fA-F]{6}$/.test(emblem_color)?emblem_color:defEmblem.emblem_color;
  const cleanWt=worktree_mode==='direct'?'direct':'isolated';
  const meta={
    slug:fullSlug,
    ...(par?{parent:par}:{}),
    title:cleanTitle,
    emblem_shape:cleanShape,
    emblem_color:cleanColor,
    worktree_mode:cleanWt,
    ...(isOngoing?{ongoing:true,decay_days:Number(decay_days)||14}:{}),
    ...(target_date?{target_date:String(target_date)}:{}),
    status:'active',
    privacy:privacy==='local_only'?'local_only':'shared',
    agents:Array.isArray(agents)?agents.map(a=>String(a).trim().toLowerCase()).filter(Boolean):[],
    repos:Array.isArray(repos)?repos.map(r=>String(r).trim()).filter(Boolean):[],
    updated_at:new Date().toISOString(),
  };

  const ruleBullets=Array.isArray(rules)&&rules.length
    ?rules.map(r=>normalizeBullet(r)).filter(Boolean).join('\n')
    :'- Define durable rules, voice, and guardrails here.';
  let body;
  if(markdown&&String(markdown).trim()){
    const parsed=parseProjectMd(String(markdown));
    body=parsed.body||`# ${cleanTitle}\n`;
  }else if(isOngoing){
    body=`# ${cleanTitle}\n\n## Working Rules\n${ruleBullets}\n\n## Current State\n- Created ${new Date().toISOString().slice(0,10)}.\n\n## Next / Blockers\n- Add initial priorities.\n`;
  }else{
    body=`# ${cleanTitle}\n\n## Working Rules\n${ruleBullets}\n\n## Current State\n- Created ${new Date().toISOString().slice(0,10)}.\n\n## Locked Decisions\n- None yet.\n\n## Next / Blockers\n- Define first milestone.\n\n## Key Paths & Artifacts\n- None linked yet.\n`;
  }

  mkdirSync(path.join(pdir,'artifacts'),{recursive:true});
  writeAtomic(path.join(pdir,'artifacts','.gitkeep'),'');
  writeAtomic(pfile,formatProjectMd(meta,body));
  regenerateIndex(dir);
  const commit=commitRepo(dir,`create(${fullSlug}): ${cleanTitle}`);
  writeSyncState(dir,fullSlug,{last_commit:commit,last_checked_at:Date.now()});
  return {slug:fullSlug,meta,commit};
}

export function updateProjectRaw(dir,rawSlug,{markdown,metaPatch,message}={}){
  const slug=normalizeSlug(rawSlug);
  const rec=readRawMeta(dir,slug);
  if(!rec)throw new Error(`Project not found: ${slug}`);

  let nextMeta={...rec.meta};
  let nextBody=rec.body;

  if(typeof markdown==='string'){
    const parsed=parseProjectMd(markdown);
    if(Object.keys(parsed.meta).length){
      nextMeta={...nextMeta,...parsed.meta,slug};
      if(rec.parent)nextMeta.parent=rec.parent;
    }
    nextBody=parsed.body;
  }
  if(metaPatch&&typeof metaPatch==='object'){
    for(const k of ['title','emblem_shape','emblem_color','worktree_mode','status','privacy','target_date','decay_days','ongoing','agents','repos']){
      if(metaPatch[k]!==undefined){
        if(metaPatch[k]===null)delete nextMeta[k];
        else nextMeta[k]=metaPatch[k];
      }
    }
  }
  nextMeta.updated_at=new Date().toISOString();

  const pfile=path.join(projectDir(dir,slug),'PROJECT.md');
  writeAtomic(pfile,formatProjectMd(nextMeta,nextBody));
  regenerateIndex(dir);
  const commit=commitRepo(dir,message||`edit(${slug}): updated PROJECT.md`);
  writeSyncState(dir,slug,{last_commit:commit});
  return {slug,meta:nextMeta,rules:parseWorkingRules(nextBody),commit};
}

export function updateWorkingRules(dir,rawSlug,rules,{mode='replace',message}={}){
  const slug=normalizeSlug(rawSlug);
  const rec=readRawMeta(dir,slug);
  if(!rec)throw new Error(`Project not found: ${slug}`);
  const clean=(Array.isArray(rules)?rules:[rules])
    .map(r=>String(r||'').trim().replace(/^[-*]\s+/,''))
    .filter(Boolean);
  const existing=parseWorkingRules(rec.body);
  const merged=mode==='append'
    ?[...existing,...clean.filter(r=>!existing.some(e=>e.toLowerCase()===r.toLowerCase()))]
    :clean;
  const doc=splitSections(rec.body);
  const sec=findOrAddSection(doc,/working rules|standing context|rules/i,'Working Rules');
  sec.heading='Working Rules';
  sec.lines=merged.length?merged.map(r=>`- ${r}`):['- No working rules yet.'];
  const nextBody=joinSections(doc);
  const nextMeta={...rec.meta,updated_at:new Date().toISOString()};
  const pfile=path.join(projectDir(dir,slug),'PROJECT.md');
  writeAtomic(pfile,formatProjectMd(nextMeta,nextBody));
  regenerateIndex(dir);
  const commit=commitRepo(dir,message||`rules(${slug}): updated working rules`);
  writeSyncState(dir,slug,{last_commit:commit});
  return {slug,rules:merged,commit};
}

export function getTrackSessions(dir,rawSlug){
  const slug=normalizeSlug(rawSlug);
  const sync=readSyncState(dir,slug);
  return sync.worker_sessions||{};
}

export function saveTrackSession(dir,rawSlug,agent,sessionId){
  const slug=normalizeSlug(rawSlug);
  const a=String(agent||'').trim().toLowerCase();
  if(!a||!sessionId)return getTrackSessions(dir,slug);
  const sync=readSyncState(dir,slug);
  const next={...(sync.worker_sessions||{}),[a]:String(sessionId)};
  writeSyncState(dir,slug,{worker_sessions:next});
  return next;
}

// --- Structured Markdown section merger (deterministic, read_only-agent-safe) ---
function splitSections(body){
  const lines=String(body||'').split(/\r?\n/);
  const preamble=[];
  const sections=[];
  let cur=null;
  for(const line of lines){
    const h=line.match(/^##\s+(.+)$/);
    if(h){
      cur={heading:h[1].trim(),lines:[]};
      sections.push(cur);
    }else if(cur){
      cur.lines.push(line);
    }else{
      preamble.push(line);
    }
  }
  return {preamble,sections};
}

function joinSections({preamble,sections}){
  const parts=[preamble.join('\n').trimEnd()];
  for(const s of sections){
    parts.push(`## ${s.heading}\n`+s.lines.join('\n').trim());
  }
  return parts.filter(Boolean).join('\n\n').trim()+'\n';
}

function findOrAddSection(doc,pattern,fallbackHeading){
  let s=doc.sections.find(sec=>pattern.test(sec.heading));
  if(!s){
    s={heading:fallbackHeading,lines:[]};
    doc.sections.push(s);
  }
  return s;
}

function normalizeBullet(text){
  const t=String(text||'').trim().replace(/^[-*]\s+/,'');
  return t?`- ${t}`:'';
}

function bulletExists(lines,candidate){
  const norm=candidate.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  if(!norm)return true;
  return lines.some(l=>l.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()===norm);
}

export function applyProjectDelta(dir,rawSlug,delta,{sourceAgent='agent',maxBytes=MAX_PROJECT_BYTES}={}){
  const slug=normalizeSlug(rawSlug);
  const rec=readRawMeta(dir,slug);
  if(!rec)throw new Error(`Project not found: ${slug}`);
  if(!delta||typeof delta!=='object')return {slug,changed:false,commit:null};

  const doc=splitSections(rec.body);
  let mutated=false;
  const dateTag=new Date().toISOString().slice(0,10);

  // 1. State updates
  if(Array.isArray(delta.state_updates)&&delta.state_updates.length){
    const sec=findOrAddSection(doc,/^Current State/i,'Current State');
    for(const item of delta.state_updates){
      const b=normalizeBullet(item);
      if(!b)continue;
      const tagged=b.includes(dateTag)?b:`${b} _(${dateTag}, @${sourceAgent})_`;
      if(!bulletExists(sec.lines,b)&&!bulletExists(sec.lines,tagged)){
        sec.lines.push(tagged);
        mutated=true;
      }
    }
  }

  // 2. Decisions supersede & add
  const decHeading=rec.meta.ongoing?'Standing Context & Rules':'Locked Decisions';
  if(Array.isArray(delta.decisions_supersede)&&delta.decisions_supersede.length){
    const sec=findOrAddSection(doc,/^(Locked Decisions|Standing Context)/i,decHeading);
    for(const sup of delta.decisions_supersede){
      const match=String(sup?.old_match||'').toLowerCase().trim();
      const repl=normalizeBullet(sup?.replacement||'');
      if(!match||!repl)continue;
      const idx=sec.lines.findIndex(l=>l.toLowerCase().includes(match));
      if(idx>=0){
        sec.lines[idx]=repl;
        mutated=true;
      }else if(!bulletExists(sec.lines,repl)){
        sec.lines.push(repl);
        mutated=true;
      }
    }
  }
  if(Array.isArray(delta.decisions_add)&&delta.decisions_add.length){
    const sec=findOrAddSection(doc,/^(Locked Decisions|Standing Context)/i,decHeading);
    // Remove placeholder "- None yet."
    sec.lines=sec.lines.filter(l=>!/^-\s+none yet\.?$/i.test(l.trim()));
    for(const item of delta.decisions_add){
      const b=normalizeBullet(item);
      if(b&&!bulletExists(sec.lines,b)){
        sec.lines.push(b);
        mutated=true;
      }
    }
  }

  // 3. Next / Blockers remove done & add new
  if((Array.isArray(delta.next_done)&&delta.next_done.length)||(Array.isArray(delta.next_add)&&delta.next_add.length)){
    const sec=findOrAddSection(doc,/^Next\s*\/\s*Blockers/i,'Next / Blockers');
    if(Array.isArray(delta.next_done)){
      for(const doneMatch of delta.next_done){
        const needle=String(doneMatch||'').toLowerCase().trim();
        if(!needle)continue;
        const before=sec.lines.length;
        sec.lines=sec.lines.filter(l=>!l.toLowerCase().includes(needle));
        if(sec.lines.length!==before)mutated=true;
      }
    }
    if(Array.isArray(delta.next_add)){
      sec.lines=sec.lines.filter(l=>!/^-\s+(add initial priorities|define first milestone)\.?$/i.test(l.trim()));
      for(const item of delta.next_add){
        const b=normalizeBullet(item);
        if(b&&!bulletExists(sec.lines,b)){
          sec.lines.push(b);
          mutated=true;
        }
      }
    }
  }

  // 4. Inline conflicts (never silently overwrite contradictory claims)
  if(Array.isArray(delta.conflicts)&&delta.conflicts.length){
    const sec=findOrAddSection(doc,/^Next\s*\/\s*Blockers/i,'Next / Blockers');
    for(const c of delta.conflicts){
      const b=normalizeBullet(`[Conflict] ${String(c).replace(/^\[Conflict\]\s*/i,'')}`);
      if(b&&!bulletExists(sec.lines,b)){
        sec.lines.push(b);
        mutated=true;
      }
    }
  }

  // 5. Artifacts
  if(Array.isArray(delta.artifacts)&&delta.artifacts.length){
    const sec=findOrAddSection(doc,/^Key Paths/i,'Key Paths & Artifacts');
    sec.lines=sec.lines.filter(l=>!/^-\s+none linked yet\.?$/i.test(l.trim()));
    for(const art of delta.artifacts){
      const label=typeof art==='string'?art:`${art.name||'Artifact'}: ${art.path||art.url||art.note||''}`.trim();
      const b=normalizeBullet(label);
      if(b&&!bulletExists(sec.lines,b)){
        sec.lines.push(b);
        mutated=true;
      }
    }
  }

  // 6. Status update (e.g. archive)
  const nextMeta={...rec.meta};
  if(delta.status&&['active','paused','archived'].includes(delta.status)&&delta.status!==nextMeta.status){
    nextMeta.status=delta.status;
    mutated=true;
  }

  if(!mutated)return {slug,changed:false,commit:null};

  // 7. Budget & decay guard: keep PROJECT.md <= maxBytes (history remains forever in git log)
  let nextBody=joinSections(doc);
  nextMeta.updated_at=new Date().toISOString();
  let formatted=formatProjectMd(nextMeta,nextBody);
  if(Buffer.byteLength(formatted,'utf8')>maxBytes){
    const curSec=doc.sections.find(s=>/^Current State/i.test(s.heading));
    while(curSec&&curSec.lines.filter(l=>l.trim().startsWith('-')).length>4&&Buffer.byteLength(formatted,'utf8')>maxBytes){
      const idx=curSec.lines.findIndex(l=>l.trim().startsWith('-'));
      if(idx<0)break;
      curSec.lines.splice(idx,1);
      nextBody=joinSections(doc);
      formatted=formatProjectMd(nextMeta,nextBody);
    }
  }

  writeAtomic(path.join(projectDir(dir,slug),'PROJECT.md'),formatted);
  regenerateIndex(dir);
  const summary=String(delta.summary||'delta update').trim().slice(0,120);
  const commit=commitRepo(dir,`sync(${slug}): @${sourceAgent} — ${summary}`);
  writeSyncState(dir,slug,{last_commit:commit,last_synced_at:Date.now(),stale_cached:false,stale_sources_cached:[]});
  return {slug,changed:true,commit,summary,bytes:Buffer.byteLength(formatted,'utf8')};
}

// --- Git History & Restore ---
export function getProjectHistory(dir,rawSlug,{limit=15}={}){
  const slug=normalizeSlug(rawSlug);
  const root=projectsRoot(dir);
  if(!existsSync(path.join(root,'.git')))return [];
  const rel=`${slug}/PROJECT.md`;
  const out=gitSync(root,['log',`-n`,String(Math.min(Math.max(+limit||15,1),50)),'--format=%H|%h|%aI|%an|%s','--',rel],{allowFail:true});
  if(!out)return [];
  return out.split(/\r?\n/).filter(Boolean).map(line=>{
    const [sha,short_sha,date,author,...rest]=line.split('|');
    return {sha,short_sha,date,author,message:rest.join('|')};
  });
}

export function getProjectDiff(dir,rawSlug,sha){
  const slug=normalizeSlug(rawSlug);
  if(!/^[a-f0-9]{6,40}$/i.test(String(sha||'')))throw new Error('Invalid commit SHA.');
  const root=projectsRoot(dir);
  const rel=`${slug}/PROJECT.md`;
  const diff=gitSync(root,['show','--format=','--unified=3',sha,'--',rel],{allowFail:true});
  return {sha,slug,diff:diff||'(no diff)'};
}

export function restoreProjectVersion(dir,rawSlug,sha){
  const slug=normalizeSlug(rawSlug);
  if(!/^[a-f0-9]{6,40}$/i.test(String(sha||'')))throw new Error('Invalid commit SHA.');
  const root=projectsRoot(dir);
  const rel=`${slug}/PROJECT.md`;
  const oldContent=gitSync(root,['show',`${sha}:${rel}`],{allowFail:false});
  const parsed=parseProjectMd(oldContent);
  const nextMeta={...parsed.meta,slug,updated_at:new Date().toISOString()};
  const par=parentOf(slug);
  if(par)nextMeta.parent=par;
  writeAtomic(path.join(projectDir(dir,slug),'PROJECT.md'),formatProjectMd(nextMeta,parsed.body));
  regenerateIndex(dir);
  const shortSha=String(sha).slice(0,7);
  const commit=commitRepo(dir,`restore(${slug}): reverted to ${shortSha}`);
  writeSyncState(dir,slug,{last_commit:commit});
  return {slug,restored_from:shortSha,commit};
}

// --- Parse strict JSON delta returned by an agent ---
export function parseAgentDelta(raw){
  const s=String(raw||'').trim();
  if(!s||/^NONE\b/i.test(s))return null;
  const fenced=s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cand=(fenced?fenced[1]:s).trim();
  const start=cand.indexOf('{'),end=cand.lastIndexOf('}');
  if(start<0||end<=start)return null;
  try{
    const obj=JSON.parse(cand.slice(start,end+1));
    if(!obj||typeof obj!=='object'||obj.none===true)return null;
    const hasData=['state_updates','decisions_add','decisions_supersede','next_add','next_done','conflicts','artifacts']
      .some(k=>Array.isArray(obj[k])&&obj[k].length>0);
    if(!hasData&&!obj.status)return null;
    return obj;
  }catch{return null;}
}

// --- Stage 1-3 Fan-Out Delta Sync ---
export async function syncProject(dir,rawSlug,{
  adapters={},
  homeDir=os.homedir(),
  sendCloud=null,
  onProgress=null,
  force=false,
  includeChildren=false,
  askAgents=true,
}={}){
  const slug=normalizeSlug(rawSlug);
  const rec=readRawMeta(dir,slug);
  if(!rec)throw new Error(`Project not found: ${slug}`);

  const results=[];
  const targets=[slug];
  if(includeChildren&&!rec.parent){
    for(const child of listProjects(dir,{status:'active',parent:slug,includeLocalOnly:true})){
      if(child.parent===slug)targets.push(child.slug);
    }
  }

  for(const targetSlug of targets){
    const targetRec=readRawMeta(dir,targetSlug);
    if(!targetRec)continue;
    onProgress?.({slug:targetSlug,stage:'checking'});
    const fresh=await checkProjectFreshness(dir,targetSlug,{homeDir});
    const repoHeads={...(readSyncState(dir,targetSlug).repo_heads||{})};
    for(const r of targetRec.meta.repos||[]){
      if(existsSync(r)){
        const h=await gitAsync(r,['rev-parse','HEAD'],{timeout:STAGE0_TIMEOUT_MS});
        if(h)repoHeads[r]=h;
      }
    }

    if(!force&&!fresh.stale){
      writeSyncState(dir,targetSlug,{last_checked_at:Date.now(),repo_heads:repoHeads,stale_cached:false,stale_sources_cached:[]});
      results.push({slug:targetSlug,changed:false,skipped:'quiet',stale_sources:[]});
      continue;
    }

    const deltas=[];
    const syncedAgents=[];

    // Deterministic 0-token git commit delta for changed repos
    if(fresh.changed_repos.length){
      const stateUpdates=[];
      for(const cr of fresh.changed_repos){
        const rName=path.basename(cr.repo);
        const top=cr.commits.slice(0,3).join('; ');
        if(top)stateUpdates.push(`Repo \`${rName}\` advanced: ${top}`);
      }
      if(stateUpdates.length){
        deltas.push({agent:'git',delta:{summary:`git updates (${fresh.changed_repos.map(c=>path.basename(c.repo)).join(', ')})`,state_updates:stateUpdates}});
        syncedAgents.push('git');
      }
    }

    // Targeted local agent transcript delta extraction (read_only safe)
    if(askAgents){
      for(const [agName,files] of Object.entries(fresh.changed_sessions||{})){
        const ad=adapters[agName];
        if(!ad||typeof ad.run!=='function'||!files.length)continue;
        onProgress?.({slug:targetSlug,stage:'agent',agent:agName});
        const fileList=files.slice(0,4).map(f=>`- ${f.path}`).join('\n');
        const prompt=[
          `[MIM Dynamic Project Sync — READ-ONLY]`,
          `Project: ${targetSlug} (${targetRec.meta.title})`,
          `Current PROJECT.md:\n${targetRec.raw.slice(0,1800)}`,
          `Inspect ONLY these recent local session files you own for material updates to "${targetRec.meta.title}":`,
          fileList,
          `If there are NO relevant new facts, decisions, or completed/new next steps, reply with exactly: NONE`,
          `Otherwise reply with ONLY a compact JSON object: {"summary":"...","state_updates":["..."],"decisions_add":["..."],"next_add":["..."],"next_done":["..."]}`,
        ].join('\n\n');
        try{
          const r=await ad.run(prompt,{isFriend:false,policy:'read_only',projectSync:true});
          const parsed=parseAgentDelta(r?.text);
          if(parsed){
            deltas.push({agent:agName,delta:parsed});
            syncedAgents.push(agName);
          }
        }catch{}
      }
    }

    // Cloud agent delta ping (shared projects only; never leaks local_only)
    const priv=effectivePrivacy(dir,targetSlug);
    const cloudPinged=[];
    if(askAgents&&priv==='shared'&&typeof sendCloud==='function'){
      const cloudAgents=(targetRec.meta.agents||[]).filter(a=>!['codex','claude','agy','opencode'].includes(a));
      for(const ca of cloudAgents){
        try{
          const ok=await sendCloud(ca,{slug:targetSlug,title:targetRec.meta.title,since:readSyncState(dir,targetSlug).last_synced_at||null});
          if(ok)cloudPinged.push(ca);
        }catch{}
      }
    }

    // Merge all collected deltas in one clean commit
    let mergedCommit=null;
    let changed=false;
    if(deltas.length){
      const combined={
        summary:deltas.map(d=>d.delta.summary).filter(Boolean).join('; ').slice(0,120)||'sync updates',
        state_updates:deltas.flatMap(d=>d.delta.state_updates||[]),
        decisions_add:deltas.flatMap(d=>d.delta.decisions_add||[]),
        decisions_supersede:deltas.flatMap(d=>d.delta.decisions_supersede||[]),
        next_add:deltas.flatMap(d=>d.delta.next_add||[]),
        next_done:deltas.flatMap(d=>d.delta.next_done||[]),
        conflicts:deltas.flatMap(d=>d.delta.conflicts||[]),
        artifacts:deltas.flatMap(d=>d.delta.artifacts||[]),
      };
      const applied=applyProjectDelta(dir,targetSlug,combined,{sourceAgent:syncedAgents.join(',')||'sync'});
      changed=!!applied.changed;
      mergedCommit=applied.commit;
    }

    writeSyncState(dir,targetSlug,{
      last_checked_at:Date.now(),
      last_synced_at:Date.now(),
      last_synced_agents:syncedAgents,
      repo_heads:repoHeads,
      stale_cached:false,
      stale_sources_cached:[],
      ...(mergedCommit?{last_commit:mergedCommit}:{}),
    });

    // Optional opt-in private GitHub backup push (shared projects only)
    let pushed=false;
    if(changed&&priv==='shared'){
      const cfg=loadProjectsConfig(dir);
      if(cfg.auto_push&&cfg.github_remote){
        const hasLocalOnly=listProjects(dir,{status:'all',includeLocalOnly:true}).some(p=>p.privacy==='local_only');
        if(!hasLocalOnly){
          const out=await gitAsync(projectsRoot(dir),['push','-u','origin','main'],{timeout:10000});
          pushed=out!==null;
        }
      }
    }

    onProgress?.({slug:targetSlug,stage:'done',changed,commit:mergedCommit});
    results.push({
      slug:targetSlug,
      changed,
      commit:mergedCommit,
      synced_agents:syncedAgents,
      cloud_pinged:cloudPinged,
      pushed,
    });
  }

  return results.length===1?results[0]:{ok:true,slug,results,changed:results.some(r=>r.changed)};
}

// quiet (optional Map slug->ms): projects found quiet are not re-checked (git + session scans) for recheckMs.
// The daemon only picks after 900 s idle, so any activity after a quiet check is re-checked on the first idle tick.
const IDLE_RECHECK_MS=15*60e3;
// One idle pass. The selector loop only moves past a checked project when it was quiet (a stale one returns), so the
// projects checked so far are recorded as quiet on the next read and when the pass ends without a candidate.
const markQuiet=pass=>{if(pass)for(const s of pass.checked.splice(0))pass.quiet.set(s,pass.now);};
function idleSyncState(dir,slug,pass){
  if(!pass)return readSyncState(dir,slug);
  markQuiet(pass);
  const q=pass.quiet.get(slug);
  if(q!==undefined&&pass.now-q<pass.recheckMs)return {last_synced_at:Infinity}; // found quiet recently: reads as cooling down, so it is skipped
  const st=readSyncState(dir,slug);
  if(!(st.last_synced_at&&pass.now-st.last_synced_at<pass.cooldownMs))pass.checked.push(slug);
  return st;
}
// --- Silent idle sync selector (0 tokens on quiet days, max 1x/day per active project) ---
export async function pickIdleSyncCandidate(dir,{homeDir=os.homedir(),cooldownMs=DAY_MS,quiet=null,recheckMs=IDLE_RECHECK_MS}={}){
  const pass=quiet?{quiet,recheckMs,cooldownMs,now:Date.now(),checked:[]}:null;
  const cfg=loadProjectsConfig(dir);
  if(cfg.idle_sync===false)return null;
  const active=listProjects(dir,{status:'active',includeLocalOnly:true});
  const now=Date.now();
  for(const p of active){
    const st=idleSyncState(dir,p.slug,pass);
    if(st.last_synced_at&&now-st.last_synced_at<cooldownMs)continue;
    const fresh=await checkProjectFreshness(dir,p.slug,{homeDir});
    if(fresh.stale)return {slug:p.slug,stale_sources:fresh.stale_sources};
  }
  markQuiet(pass);return null;
}
