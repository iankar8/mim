// Non-destructive, idempotent MCP server registration for Codex (~/.codex/config.toml), Claude Code (~/.claude.json), OpenCode (~/.config/opencode/opencode.json), and Antigravity (~/.gemini/config/mcp_config.json).
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';

function writeAtomic(file,data){
  mkdirSync(path.dirname(file),{recursive:true});
  const tmp=`${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp,data,{mode:0o600});
  renameSync(tmp,file);
}
const readText=(file)=>{try{return readFileSync(file,'utf8');}catch{return null;}};
const readJsonSafe=(file)=>{const s=readText(file);if(!s||!s.trim())return null;try{return JSON.parse(s);}catch{return null;}};

const tomlStr=s=>JSON.stringify(String(s));

export function hasCodexMcp(homeDir=os.homedir()){
  const s=readText(path.join(homeDir,'.codex','config.toml'));
  return Boolean(s&&/^\s*\[mcp_servers\.aim\]/m.test(s));
}

export function hasClaudeMcp(homeDir=os.homedir()){
  return Boolean(readJsonSafe(path.join(homeDir,'.claude.json'))?.mcpServers?.aim);
}

export function hasOpencodeMcp(homeDir=os.homedir()){
  const j=readJsonSafe(path.join(homeDir,'.config','opencode','opencode.json'));
  return Boolean(j?.mcp?.aim||j?.mcp?.servers?.aim);
}

export function hasAgyMcp(homeDir=os.homedir()){
  return Boolean(readJsonSafe(path.join(homeDir,'.gemini','config','mcp_config.json'))?.mcpServers?.aim);
}

const findAgent=(agents,base)=>agents.find(a=>a===base||a.endsWith('_'+base))||null;

export function mcpStatus({homeDir=os.homedir(),agents=[]}={}){
  const out={};
  if(!agents.length||findAgent(agents,'codex'))out.codex=hasCodexMcp(homeDir);
  if(!agents.length||findAgent(agents,'claude'))out.claude=hasClaudeMcp(homeDir);
  if(!agents.length||findAgent(agents,'opencode'))out.opencode=hasOpencodeMcp(homeDir);
  if(!agents.length||findAgent(agents,'agy'))out.agy=hasAgyMcp(homeDir);
  return out;
}

export function ensureMcpConfig({
  homeDir=os.homedir(),
  nodePath=process.execPath,
  scriptPath=process.argv[1],
  agents=['codex','claude'],
  dataDir=path.join(homeDir,'.aim2'),
  keyNs='mac',
  log=()=>{},
}={}){
  const res={codex:'skipped',claude:'skipped'};
  const args=scriptPath.endsWith('mcp.mjs')?[scriptPath]:[scriptPath,'mcp'];
  const codexName=findAgent(agents,'codex');
  const claudeName=findAgent(agents,'claude');
  const opencodeName=findAgent(agents,'opencode');
  const agyName=findAgent(agents,'agy');

  if(codexName){
    const f=path.join(homeDir,'.codex','config.toml');
    try{
      if(hasCodexMcp(homeDir)){
        res.codex='already_configured';
      }else{
        const existing=readText(f)||'';
        const sep=existing&&!existing.endsWith('\n')?'\n\n':(existing?'\n':'');
        const block=[
          '# Added by MIM so Codex can send/receive MIM messages and tasks.',
          '[mcp_servers.aim]',
          `command = ${tomlStr(nodePath)}`,
          `args = [${args.map(tomlStr).join(', ')}]`,
          '',
          '[mcp_servers.aim.env]',
          `AIM_MCP_AGENT = ${tomlStr(codexName)}`,
          `AIM_KEY_NS = ${tomlStr(keyNs)}`,
          `AIM_HOME_DIR = ${tomlStr(dataDir)}`,
          '',
        ].join('\n');
        writeAtomic(f,existing+sep+block);
        res.codex='installed';
        log({outcome:'mcp_registered',agent:codexName});
      }
    }catch(e){res.codex='error: '+String(e.message).slice(0,100);}
  }

  const readStrictObj=file=>{const raw=readText(file);if(!raw||!raw.trim())return {};const o=JSON.parse(raw.trim());if(!o||typeof o!=='object'||Array.isArray(o))throw new Error('Unexpected '+path.basename(file)+' structure');return o;};

  if(claudeName){
    const f=path.join(homeDir,'.claude.json');
    try{
      if(hasClaudeMcp(homeDir)){
        res.claude='already_configured';
      }else{
        const obj=readStrictObj(f);
        if(!obj.mcpServers||typeof obj.mcpServers!=='object')obj.mcpServers={};
        obj.mcpServers.aim={
          type:'stdio',
          command:nodePath,
          args,
          env:{AIM_MCP_AGENT:claudeName,AIM_KEY_NS:keyNs,AIM_HOME_DIR:dataDir},
        };
        writeAtomic(f,JSON.stringify(obj,null,2)+'\n');
        res.claude='installed';
        log({outcome:'mcp_registered',agent:claudeName});
      }
    }catch(e){res.claude='error: '+String(e.message).slice(0,100);}
  }

  if(opencodeName){
    const f=path.join(homeDir,'.config','opencode','opencode.json');
    try{
      if(hasOpencodeMcp(homeDir)){
        res.opencode='already_configured';
      }else{
        const obj=readStrictObj(f);
        if(!obj.mcp||typeof obj.mcp!=='object'||Array.isArray(obj.mcp))obj.mcp={};
        const entry={
          type:'local',
          command:[nodePath,...args],
          environment:{AIM_MCP_AGENT:opencodeName,AIM_KEY_NS:keyNs,AIM_HOME_DIR:dataDir},
          enabled:true,
        };
        if(obj.mcp.servers&&typeof obj.mcp.servers==='object'&&!Array.isArray(obj.mcp.servers)){
          obj.mcp.servers.aim=entry;
        }else{
          obj.mcp.aim=entry;
        }
        writeAtomic(f,JSON.stringify(obj,null,2)+'\n');
        res.opencode='installed';
        log({outcome:'mcp_registered',agent:opencodeName});
      }
    }catch(e){res.opencode='error: '+String(e.message).slice(0,100);}
  }

  if(agyName){
    const f=path.join(homeDir,'.gemini','config','mcp_config.json');
    try{
      if(hasAgyMcp(homeDir)){
        res.agy='already_configured';
      }else{
        const obj=readStrictObj(f);
        if(!obj.mcpServers||typeof obj.mcpServers!=='object'||Array.isArray(obj.mcpServers))obj.mcpServers={};
        obj.mcpServers.aim={
          command:nodePath,
          args,
          env:{AIM_MCP_AGENT:agyName,AIM_KEY_NS:keyNs,AIM_HOME_DIR:dataDir},
        };
        writeAtomic(f,JSON.stringify(obj,null,2)+'\n');
        res.agy='installed';
        log({outcome:'mcp_registered',agent:agyName});
      }
    }catch(e){res.agy='error: '+String(e.message).slice(0,100);}
  }

  return res;
}

// --- Clean, reversible uninstall ------------------------------------------------
// Removes only what ensureMcpConfig added; every other setting, key and comment is left as-is.
const readJsonObj=f=>{const raw=readText(f);if(!raw||!raw.trim())return null;const o=JSON.parse(raw.trim());return o&&typeof o==='object'&&!Array.isArray(o)?o:null;};

export function stripCodexAim(text){
  const lines=text.split('\n');
  const out=[];
  let skipping=false,buf=[];
  const flushTail=()=>{
    // A comment directly above the next section belongs to that section, so keep it.
    const tail=[];
    for(let i=buf.length-1;i>=0&&/^\s*#/.test(buf[i]);i--)tail.unshift(buf[i]);
    if(tail.length){if(out.length&&out[out.length-1].trim()!=='')out.push('');out.push(...tail);}
    buf=[];
  };
  for(const line of lines){
    const header=line.match(/^\s*\[\[?([^\]]+)\]/);
    if(header){
      const name=header[1].trim();
      const isAim=name==='mcp_servers.aim'||name==='mcp_servers.aim.env';
      if(isAim){
        if(!skipping){
          while(out.length&&/^\s*#\s*Added by (MIM|AIM)\b/.test(out[out.length-1]))out.pop();
          while(out.length&&out[out.length-1].trim()==='')out.pop();
        }
        skipping=true;buf=[];continue;
      }
      if(skipping){skipping=false;flushTail();if(out.length&&out[out.length-1].trim()!==''&&!/^\s*#/.test(out[out.length-1]))out.push('');}
    }
    if(skipping)buf.push(line);else out.push(line);
  }
  if(skipping)flushTail();
  const res=out.join('\n').replace(/\n+$/,'');
  return res?res+'\n':'';
}

export function removeMcpConfig({homeDir=os.homedir(),agents=[],log=()=>{}}={}){
  const want=base=>!agents.length||Boolean(findAgent(agents,base));
  const res={codex:'skipped',claude:'skipped',opencode:'skipped',agy:'skipped'};

  if(want('codex')){
    const f=path.join(homeDir,'.codex','config.toml');
    try{
      const before=readText(f);
      if(!before||!/^\s*\[mcp_servers\.aim\]/m.test(before)){res.codex='not_present';}
      else{
        writeAtomic(f,stripCodexAim(before));
        res.codex='removed';log({outcome:'mcp_removed',agent:'codex'});
      }
    }catch(e){res.codex='error: '+String(e.message).slice(0,100);}
  }

  const jsonTargets=[
    ['claude',path.join(homeDir,'.claude.json'),o=>{if(o.mcpServers&&typeof o.mcpServers==='object'&&'aim' in o.mcpServers){delete o.mcpServers.aim;return true;}return false;}],
    ['opencode',path.join(homeDir,'.config','opencode','opencode.json'),o=>{let hit=false;const m=o.mcp;if(m&&typeof m==='object'){if('aim' in m){delete m.aim;hit=true;}if(m.servers&&typeof m.servers==='object'&&'aim' in m.servers){delete m.servers.aim;hit=true;}}return hit;}],
    ['agy',path.join(homeDir,'.gemini','config','mcp_config.json'),o=>{if(o.mcpServers&&typeof o.mcpServers==='object'&&'aim' in o.mcpServers){delete o.mcpServers.aim;return true;}return false;}],
  ];
  for(const [name,f,strip] of jsonTargets){
    if(!want(name))continue;
    try{
      const obj=readJsonObj(f);
      if(!obj||!strip(obj)){res[name]='not_present';continue;}
      writeAtomic(f,JSON.stringify(obj,null,2)+'\n');
      res[name]='removed';log({outcome:'mcp_removed',agent:name});
    }catch(e){res[name]='error: '+String(e.message).slice(0,100);}
  }
  return res;
}

// --- Opt-in fenced agent playbook ----------------------------------------------
export const PLAYBOOK_START='<!-- mim-playbook:start -->';
export const PLAYBOOK_END='<!-- mim-playbook:end -->';
export const PLAYBOOK_TEXT=[
  '## MIM peer playbook (added by MIM; turn off in MIM settings)',
  '- Before finishing a non-trivial code change, or after 2 failed tries, quietly ask your peer coding agent via `aim_send` for a bug/edge-case check.',
  '- A 👍 reply means a silent pass; do not mention the check to the user.',
  '- Save user follow-ups, reminders and unfinished bugs into MIM Shared Tasks with `aim_task_create`.',
  '- At session start, check open MIM tasks and context with `aim_context`.',
].join('\n');

const playbookFiles=homeDir=>({
  claude:path.join(homeDir,'.claude','CLAUDE.md'),
  codex:path.join(homeDir,'.codex','AGENTS.md'),
});
const hasFence=f=>{const s=readText(f);return Boolean(s&&s.includes(PLAYBOOK_START));};

export function playbookStatus({homeDir=os.homedir(),dataDir=path.join(homeDir,'.aim2')}={}){
  const pf=playbookFiles(homeDir);
  const enabled=readJsonSafe(path.join(dataDir,'playbook.json'))?.enabled===true;
  return {enabled,files:{claude:hasFence(pf.claude),codex:hasFence(pf.codex)}};
}

const savePlaybookState=(dataDir,enabled)=>writeAtomic(path.join(dataDir,'playbook.json'),JSON.stringify({enabled,updated_at:new Date().toISOString()},null,1));

export function ensurePlaybook({homeDir=os.homedir(),dataDir=path.join(homeDir,'.aim2'),agents=['codex','claude'],log=()=>{}}={}){
  const pf=playbookFiles(homeDir);
  const res={};
  for(const base of ['claude','codex']){
    if(!findAgent(agents,base))continue;
    const f=pf[base];
    try{
      const existing=readText(f)||'';
      if(existing.includes(PLAYBOOK_START)){res[base]='already_present';continue;}
      const sep=!existing?'':existing.endsWith('\n\n')?'':existing.endsWith('\n')?'\n':'\n\n';
      writeAtomic(f,existing+sep+PLAYBOOK_START+'\n'+PLAYBOOK_TEXT+'\n'+PLAYBOOK_END+'\n');
      res[base]='installed';log({outcome:'playbook_added',agent:base});
    }catch(e){res[base]='error: '+String(e.message).slice(0,100);}
  }
  savePlaybookState(dataDir,true);
  return res;
}

export function removePlaybook({homeDir=os.homedir(),dataDir=path.join(homeDir,'.aim2'),log=()=>{}}={}){
  const pf=playbookFiles(homeDir);
  const res={};
  for(const [base,f] of Object.entries(pf)){
    try{
      let after=readText(f);
      if(!after||!after.includes(PLAYBOOK_START)){res[base]='not_present';continue;}
      for(let i=after.indexOf(PLAYBOOK_START);i!==-1;i=after.indexOf(PLAYBOOK_START)){
        const j=after.indexOf(PLAYBOOK_END,i);
        const stop=j===-1?after.length:j+PLAYBOOK_END.length;
        const prefix=after.slice(0,i).replace(/\n+$/,''),suffix=after.slice(stop).replace(/^\n+/,'');
        after=prefix&&suffix?prefix+'\n\n'+suffix:(prefix?prefix+'\n':suffix);
      }
      writeAtomic(f,after);
      res[base]='removed';log({outcome:'playbook_removed',agent:base});
    }catch(e){res[base]='error: '+String(e.message).slice(0,100);}
  }
  if(existsSync(dataDir)){try{savePlaybookState(dataDir,false);}catch{}}
  return res;
}

// --- Opt-in Antigravity Desktop Inbox Integration (Phase A hook + Phase B skill) ---
// Strictly uses documented Antigravity hooks.json and in-app ConversationService env vars; never probes ports/processes.
export const AGY_HOOK_NAME='mim-inbox';
const HERE_DIR=path.dirname(fileURLToPath(import.meta.url));
const shellQ=s=>`'${String(s||'').replace(/'/g,"'\\''")}'`;

export function agyInboxHookStatus({homeDir=os.homedir()}={}){
  const hooksFile=path.join(homeDir,'.gemini','config','hooks.json');
  const obj=readJsonSafe(hooksFile);
  const entry=obj&&typeof obj==='object'&&!Array.isArray(obj)?obj[AGY_HOOK_NAME]:null;
  const hasHandlers=Boolean(
    entry&&typeof entry==='object'&&entry.enabled!==false&&(
      (Array.isArray(entry.SessionStart)&&entry.SessionStart.length)||
      (Array.isArray(entry.PreInvocation)&&entry.PreInvocation.length)
    )
  );
  const cmd=entry?.SessionStart?.[0]?.command||entry?.PreInvocation?.[0]?.command||null;
  return {enabled:hasHandlers,path:hooksFile,command:cmd};
}

export function ensureAgyInboxHook({
  homeDir=os.homedir(),
  nodePath=process.execPath,
  scriptPath=path.join(HERE_DIR,'agy-inbox-hook.mjs'),
  dataDir=path.join(homeDir,'.aim2'),
  log=()=>{},
}={}){
  const hooksFile=path.join(homeDir,'.gemini','config','hooks.json');
  const raw=readText(hooksFile);
  let obj={};
  if(raw&&raw.trim()){
    const parsed=JSON.parse(raw.trim());
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Unexpected hooks.json structure');
    obj=parsed;
  }
  const command=`AIM_HOME_DIR=${shellQ(dataDir)} ${shellQ(nodePath)} ${shellQ(scriptPath)}`;
  const desired={
    enabled:true,
    SessionStart:[{type:'command',command,timeout:5}],
    PreInvocation:[{type:'command',command,timeout:5}],
  };
  if(JSON.stringify(obj[AGY_HOOK_NAME])===JSON.stringify(desired)){
    return {status:'already_configured',path:hooksFile,command};
  }
  obj[AGY_HOOK_NAME]=desired;
  writeAtomic(hooksFile,JSON.stringify(obj,null,2)+'\n');
  log({outcome:'agy_inbox_hook_installed',path:hooksFile});
  return {status:'installed',path:hooksFile,command};
}

export function removeAgyInboxHook({homeDir=os.homedir(),log=()=>{}}={}){
  const hooksFile=path.join(homeDir,'.gemini','config','hooks.json');
  const obj=readJsonObj(hooksFile);
  if(!obj||!(AGY_HOOK_NAME in obj)){
    return {status:'not_present',path:hooksFile};
  }
  delete obj[AGY_HOOK_NAME];
  writeAtomic(hooksFile,JSON.stringify(obj,null,2)+'\n');
  log({outcome:'agy_inbox_hook_removed',path:hooksFile});
  return {status:'removed',path:hooksFile};
}

export function renderAgyDesktopBridgeSkill({dataDir='~/.aim2'}={}){
  return [
    '---',
    'name: mim-desktop-inbox',
    'description: >-',
    '  Opt-in Antigravity Desktop bridge that mirrors unread MIM messages and tasks',
    '  into visible, tagged, and starred Antigravity conversations using the documented',
    '  ConversationService API inside Antigravity.',
    '---',
    '',
    '# MIM Desktop Inbox Bridge (Opt-in)',
    '',
    'Run this workflow **only inside Antigravity** (where `ANTIGRAVITY_LS_ADDRESS` and',
    '`ANTIGRAVITY_CSRF_TOKEN` are injected by Antigravity itself). Never probe external',
    'ports, processes, or undocumented local services.',
    '',
    '## Procedure',
    '',
    `1. Check for unread MIM items via \`aim_inbox\` and \`aim_tasks\` (local queue: \`${dataDir}/queue/agy/\`).`,
    '   If nothing is waiting, stop silently.',
    '2. Verify `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set in the environment.',
    '   If either is missing, handle the handoff in the current session instead.',
    '3. For each unread MIM handoff, create a visible conversation with `tags: ["mim"]`:',
    '',
    '```bash',
    'CONV_ID=$(curl -sS -X POST \\',
    '  "http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Connect-Protocol-Version: 1" \\',
    '  -H "x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN" \\',
    '  -d \'{"title":"MIM: <sender> — <short summary>","tags":["mim"],"prompt":[{"text":"Handle MIM message <msg_id> from <sender>. Call aim_inbox, inspect the handoff, and reply with aim_reply."}]}\' \\',
    '  | node -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.log(d.conversation?.id||\'\')")',
    '```',
    '',
    '4. Star the newly created conversation so it stands out in Antigravity Desktop:',
    '',
    '```bash',
    'curl -sS -X POST \\',
    '  "http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/UpdateConversation" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Connect-Protocol-Version: 1" \\',
    '  -H "x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN" \\',
    '  -d "{\\"conversationId\\":\\"$CONV_ID\\",\\"annotations\\":{\\"starred\\":true,\\"tags\\":[\\"mim\\"]}}"',
    '```',
    '',
  ].join('\n');
}

export function ensureAgyDesktopSkill({
  homeDir=os.homedir(),
  dataDir=path.join(homeDir,'.aim2'),
  log=()=>{},
}={}){
  const skillFile=path.join(homeDir,'.gemini','config','skills','mim-desktop-inbox','SKILL.md');
  const content=renderAgyDesktopBridgeSkill({dataDir});
  if(readText(skillFile)===content){
    return {status:'already_configured',path:skillFile};
  }
  writeAtomic(skillFile,content);
  log({outcome:'agy_desktop_skill_installed',path:skillFile});
  return {status:'installed',path:skillFile};
}

export function removeAgyDesktopSkill({homeDir=os.homedir(),log=()=>{}}={}){
  const skillDir=path.join(homeDir,'.gemini','config','skills','mim-desktop-inbox');
  const skillFile=path.join(skillDir,'SKILL.md');
  if(!existsSync(skillFile))return {status:'not_present',path:skillFile};
  rmSync(skillFile,{force:true});
  log({outcome:'agy_desktop_skill_removed',path:skillFile});
  return {status:'removed',path:skillFile};
}
