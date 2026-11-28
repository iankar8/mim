// Non-destructive, idempotent MCP server registration for Codex (~/.codex/config.toml), Claude Code (~/.claude.json), OpenCode (~/.config/opencode/opencode.json), and Antigravity (~/.gemini/config/mcp_config.json).
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomBytes} from 'node:crypto';

function writeAtomic(file,data){
  mkdirSync(path.dirname(file),{recursive:true});
  const tmp=`${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp,data,{mode:0o600});
  renameSync(tmp,file);
}

const tomlStr=s=>JSON.stringify(String(s));

export function hasCodexMcp(homeDir=os.homedir()){
  const f=path.join(homeDir,'.codex','config.toml');
  if(!existsSync(f))return false;
  try{return /^\s*\[mcp_servers\.aim\]/m.test(readFileSync(f,'utf8'));}catch{return false;}
}

export function hasClaudeMcp(homeDir=os.homedir()){
  const f=path.join(homeDir,'.claude.json');
  if(!existsSync(f))return false;
  try{const j=JSON.parse(readFileSync(f,'utf8'));return Boolean(j?.mcpServers?.aim);}catch{return false;}
}

export function hasOpencodeMcp(homeDir=os.homedir()){
  const f=path.join(homeDir,'.config','opencode','opencode.json');
  if(!existsSync(f))return false;
  try{const j=JSON.parse(readFileSync(f,'utf8'));return Boolean(j?.mcp?.aim||j?.mcp?.servers?.aim);}catch{return false;}
}

export function hasAgyMcp(homeDir=os.homedir()){
  const f=path.join(homeDir,'.gemini','config','mcp_config.json');
  if(!existsSync(f))return false;
  try{const j=JSON.parse(readFileSync(f,'utf8'));return Boolean(j?.mcpServers?.aim);}catch{return false;}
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
        const existing=existsSync(f)?readFileSync(f,'utf8'):'';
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

  if(claudeName){
    const f=path.join(homeDir,'.claude.json');
    try{
      if(hasClaudeMcp(homeDir)){
        res.claude='already_configured';
      }else{
        let obj={};
        if(existsSync(f)){
          const raw=readFileSync(f,'utf8').trim();
          if(raw)obj=JSON.parse(raw);
        }
        if(!obj||typeof obj!=='object'||Array.isArray(obj))throw new Error('Unexpected ~/.claude.json structure');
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
        let obj={};
        if(existsSync(f)){
          const raw=readFileSync(f,'utf8').trim();
          if(raw)obj=JSON.parse(raw);
        }
        if(!obj||typeof obj!=='object'||Array.isArray(obj))throw new Error('Unexpected opencode.json structure');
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
        let obj={};
        if(existsSync(f)){
          const raw=readFileSync(f,'utf8').trim();
          if(raw)obj=JSON.parse(raw);
        }
        if(!obj||typeof obj!=='object'||Array.isArray(obj))throw new Error('Unexpected mcp_config.json structure');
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
