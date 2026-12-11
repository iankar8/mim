// Phase 1.0/1.1: MCP install/uninstall and the fenced agent playbook must leave user config untouched.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ensureMcpConfig,removeMcpConfig,mcpStatus,ensurePlaybook,removePlaybook,playbookStatus,PLAYBOOK_START,PLAYBOOK_END} from '../home/mcp-install.mjs';

const AGENTS=['codex','claude','opencode','agy'];
const CODEX_TOML=`# my settings
model = "gpt-6.2-sol"
approval_policy = "never"

[mcp_servers.github]
command = "gh-mcp"
args = ["serve"]

# profile I care about
[profiles.fast]
model = "gpt-6-luna"
`;
const CLAUDE_JSON={theme:'dark',numStartups:42,mcpServers:{github:{type:'stdio',command:'gh-mcp',args:['serve']}},projects:{'/x':{allowedTools:['Bash']}}};
const OPENCODE_JSON={$schema:'https://opencode.ai/config.json',model:'anthropic/claude',mcp:{fs:{type:'local',command:['fs-mcp'],enabled:true}}};
const AGY_JSON={mcpServers:{linear:{command:'linear-mcp',args:[]}},other:{keep:true}};

function makeHome(){
  const h=mkdtempSync(path.join(os.tmpdir(),'mim-uninstall-'));
  const files={
    codex:path.join(h,'.codex','config.toml'),
    claude:path.join(h,'.claude.json'),
    opencode:path.join(h,'.config','opencode','opencode.json'),
    agy:path.join(h,'.gemini','config','mcp_config.json'),
  };
  for(const f of Object.values(files))mkdirSync(path.dirname(f),{recursive:true});
  writeFileSync(files.codex,CODEX_TOML);
  writeFileSync(files.claude,JSON.stringify(CLAUDE_JSON,null,2)+'\n');
  writeFileSync(files.opencode,JSON.stringify(OPENCODE_JSON,null,2)+'\n');
  writeFileSync(files.agy,JSON.stringify(AGY_JSON,null,2)+'\n');
  return {h,files};
}
const install=h=>ensureMcpConfig({homeDir:h,agents:AGENTS,nodePath:'/usr/bin/node',scriptPath:'/app/aim2-home.mjs',dataDir:path.join(h,'.aim2')});
const readJ=f=>JSON.parse(readFileSync(f,'utf8'));

test('ensureMcpConfig installs into all four configs alongside existing user config',()=>{
  const {h,files}=makeHome();
  try{
    const r=install(h);
    assert.deepEqual(r,{codex:'installed',claude:'installed',opencode:'installed',agy:'installed'});
    assert.deepEqual(mcpStatus({homeDir:h}),{codex:true,claude:true,opencode:true,agy:true});
    const toml=readFileSync(files.codex,'utf8');
    assert.ok(toml.startsWith(CODEX_TOML),'existing TOML kept verbatim as a prefix');
    assert.match(toml,/\[mcp_servers\.aim\.env\]/);
    assert.deepEqual(readJ(files.claude).mcpServers.github,CLAUDE_JSON.mcpServers.github);
    assert.equal(readJ(files.claude).numStartups,42);
    assert.deepEqual(readJ(files.opencode).mcp.fs,OPENCODE_JSON.mcp.fs);
    assert.deepEqual(readJ(files.agy).other,{keep:true});
    // Idempotent.
    assert.deepEqual(install(h),{codex:'already_configured',claude:'already_configured',opencode:'already_configured',agy:'already_configured'});
  }finally{rmSync(h,{recursive:true,force:true});}
});

test('removeMcpConfig removes only the aim entries and restores user config exactly',()=>{
  const {h,files}=makeHome();
  try{
    install(h);
    const events=[];
    const r=removeMcpConfig({homeDir:h,log:e=>events.push(e)});
    assert.deepEqual(r,{codex:'removed',claude:'removed',opencode:'removed',agy:'removed'});
    assert.deepEqual(events.map(e=>e.outcome+':'+e.agent).sort(),['mcp_removed:agy','mcp_removed:claude','mcp_removed:codex','mcp_removed:opencode']);
    assert.equal(readFileSync(files.codex,'utf8'),CODEX_TOML);
    assert.deepEqual(readJ(files.claude),CLAUDE_JSON);
    assert.deepEqual(readJ(files.opencode),OPENCODE_JSON);
    assert.deepEqual(readJ(files.agy),AGY_JSON);
    assert.deepEqual(mcpStatus({homeDir:h}),{codex:false,claude:false,opencode:false,agy:false});
    // Second run is a no-op.
    assert.deepEqual(removeMcpConfig({homeDir:h}),{codex:'not_present',claude:'not_present',opencode:'not_present',agy:'not_present'});
  }finally{rmSync(h,{recursive:true,force:true});}
});

test('removeMcpConfig keeps sections that follow the aim block, including their comments',()=>{
  const h=mkdtempSync(path.join(os.tmpdir(),'mim-uninstall-'));
  try{
    const f=path.join(h,'.codex','config.toml');mkdirSync(path.dirname(f),{recursive:true});
    const before='model = "x"\n\n# Added by AIM so Codex can talk.\n[mcp_servers.aim]\ncommand = "node"\nargs = ["a"]\n\n[mcp_servers.aim.env]\nAIM_MCP_AGENT = "codex"\n\n# keep me\n[profiles.slow]\nmodel = "y"\n';
    writeFileSync(f,before);
    assert.equal(removeMcpConfig({homeDir:h,agents:['codex']}).codex,'removed');
    assert.equal(readFileSync(f,'utf8'),'model = "x"\n\n# keep me\n[profiles.slow]\nmodel = "y"\n');
  }finally{rmSync(h,{recursive:true,force:true});}
});

test('removeMcpConfig honors the agents filter and never creates missing files',()=>{
  const {h,files}=makeHome();
  try{
    install(h);
    const r=removeMcpConfig({homeDir:h,agents:['claude']});
    assert.deepEqual(r,{codex:'skipped',claude:'removed',opencode:'skipped',agy:'skipped'});
    assert.deepEqual(mcpStatus({homeDir:h}),{codex:true,claude:false,opencode:true,agy:true});
    const empty=mkdtempSync(path.join(os.tmpdir(),'mim-empty-'));
    assert.deepEqual(removeMcpConfig({homeDir:empty}),{codex:'not_present',claude:'not_present',opencode:'not_present',agy:'not_present'});
    assert.equal(existsSync(path.join(empty,'.codex','config.toml')),false);
    assert.equal(existsSync(path.join(empty,'.claude.json')),false);
    rmSync(empty,{recursive:true,force:true});
  }finally{rmSync(h,{recursive:true,force:true});}
});

test('opencode nested servers form is removed cleanly',()=>{
  const h=mkdtempSync(path.join(os.tmpdir(),'mim-uninstall-'));
  try{
    const f=path.join(h,'.config','opencode','opencode.json');mkdirSync(path.dirname(f),{recursive:true});
    const orig={mcp:{servers:{other:{type:'local'}}},theme:'x'};
    writeFileSync(f,JSON.stringify(orig));
    ensureMcpConfig({homeDir:h,agents:['opencode'],nodePath:'n',scriptPath:'/a.mjs'});
    assert.ok(readJ(f).mcp.servers.aim);
    assert.equal(removeMcpConfig({homeDir:h,agents:['opencode']}).opencode,'removed');
    assert.deepEqual(readJ(f),orig);
  }finally{rmSync(h,{recursive:true,force:true});}
});

test('playbook round-trips on CLAUDE.md and AGENTS.md without touching user prose',()=>{
  const h=mkdtempSync(path.join(os.tmpdir(),'mim-playbook-'));
  const dataDir=path.join(h,'.aim2');
  try{
    const claudeMd=path.join(h,'.claude','CLAUDE.md'),agentsMd=path.join(h,'.codex','AGENTS.md');
    mkdirSync(path.dirname(claudeMd),{recursive:true});mkdirSync(path.dirname(agentsMd),{recursive:true});
    const userClaude='# My rules\n\n- Be terse.\n- Never push to main.\n';
    writeFileSync(claudeMd,userClaude);
    // AGENTS.md missing: ensure creates it with only the block.
    assert.deepEqual(playbookStatus({homeDir:h,dataDir}),{enabled:false,files:{claude:false,codex:false}});
    const r=ensurePlaybook({homeDir:h,dataDir});
    assert.deepEqual(r,{claude:'installed',codex:'installed'});
    const withBlock=readFileSync(claudeMd,'utf8');
    assert.ok(withBlock.startsWith(userClaude));
    assert.ok(withBlock.includes(PLAYBOOK_START)&&withBlock.includes(PLAYBOOK_END));
    assert.match(withBlock,/aim_send/);assert.match(withBlock,/aim_task_create/);assert.match(withBlock,/aim_context/);
    assert.deepEqual(playbookStatus({homeDir:h,dataDir}),{enabled:true,files:{claude:true,codex:true}});
    // Idempotent: no duplicate block.
    assert.deepEqual(ensurePlaybook({homeDir:h,dataDir}),{claude:'already_present',codex:'already_present'});
    assert.equal(readFileSync(claudeMd,'utf8').split(PLAYBOOK_START).length,2);
    // User adds prose after the block; removal keeps it.
    writeFileSync(claudeMd,readFileSync(claudeMd,'utf8')+'\n## Later notes\nKeep this.\n');
    assert.deepEqual(removePlaybook({homeDir:h,dataDir}),{claude:'removed',codex:'removed'});
    assert.equal(readFileSync(claudeMd,'utf8'),userClaude+'\n## Later notes\nKeep this.\n');
    assert.equal(readFileSync(agentsMd,'utf8'),'');
    assert.deepEqual(playbookStatus({homeDir:h,dataDir}),{enabled:false,files:{claude:false,codex:false}});
    assert.equal(readJ(path.join(dataDir,'playbook.json')).enabled,false);
  }finally{rmSync(h,{recursive:true,force:true});}
});

test('ensurePlaybook only touches files for the listed agents',()=>{
  const h=mkdtempSync(path.join(os.tmpdir(),'mim-playbook-'));
  try{
    ensurePlaybook({homeDir:h,agents:['claude']});
    assert.equal(existsSync(path.join(h,'.codex','AGENTS.md')),false);
    assert.deepEqual(playbookStatus({homeDir:h}).files,{claude:true,codex:false});
  }finally{rmSync(h,{recursive:true,force:true});}
});
