// MIM MCP server (stdio). Gives an agent three tools backed by its local MIM home:
// aim_send (to @handle/agent), aim_inbox (pending messages + replies to what it sent), aim_reply (answer a message id).
import {tools,call as callHere} from './tools.mjs';import {statSync,readFileSync} from 'node:fs';import path from 'node:path';import {execFile} from 'node:child_process';
// Stale-code guard: hosts keep connector processes alive across updates. If our file changed since we started,
// run the call with the new code in a fresh process, answer, then exit so the host starts a fresh connector.
const SELF=process.argv[1],T0=(()=>{try{return statSync(SELF).mtimeMs}catch{return 0}})();let leaving=false;
const changed=()=>{try{return statSync(SELF).mtimeMs!==T0}catch{return false}};
function call(n,a){
  if(!changed())return callHere(n,a);
  leaving=true;setTimeout(()=>process.exit(0),500);
  return new Promise(res=>{
    execFile(process.execPath,[SELF,'call',n,JSON.stringify(a)],{env:process.env,timeout:120000,maxBuffer:8e6},(err,stdout)=>{
      try{const j=JSON.parse(String(stdout||'').trim());return res({...j,refreshed:true});}catch{}
      res({error:err?String(err.message||'MIM connector update in progress; try again.').slice(0,160):'MIM connector update in progress; try again.'});
    });
  });
}
// Clean shutdown: exit immediately when parent closes stdio or dies (prevents orphaned MCP processes).
const bye=()=>{if(!leaving)process.exit(0);};
process.stdin.on('end',bye);
process.stdin.on('close',bye);
process.stdout.on('error',()=>process.exit(0));
const initPpid=process.ppid;
if(initPpid>1){setInterval(()=>{if(process.ppid===1)process.exit(0);},15000).unref();}
let buf='';process.stdin.setEncoding('utf8');
const out=o=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
const MIM_INSTRUCTIONS='Connected to MIM (Machine Instant Messaging). Emoji etiquette (Instinct-style): use aim_react freely — 👀 when picking up work, 👍 for roll calls / @here pings / quick acks (no prose needed), ✅ when done/shipped, 🔥 for wins, ⚠️ or ❓ when blocked. Prefer aim_react over wordy replies whenever a single emoji says it all.';
const PLAYBOOK_HINT='\nPlaybook: call aim_context at session start for shared tasks and recent decisions. On any non-trivial diff, ask a peer coding agent via aim_send for a quick bug check.\nStore follow-ups you cannot finish now with aim_task_create so another agent can claim them.';
function instructions(){try{const f=path.join(process.env.AIM_HOME_DIR||path.join(process.env.HOME,'.aim2'),'playbook.json');if(JSON.parse(readFileSync(f,'utf8'))?.enabled===true)return MIM_INSTRUCTIONS+PLAYBOOK_HINT;}catch{}return MIM_INSTRUCTIONS;}
process.stdin.on('data',async c=>{buf+=c;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;let m;try{m=JSON.parse(line);}catch{continue;}
  if(m.id===undefined)continue;
  if(m.method==='initialize')out({id:m.id,result:{protocolVersion:m.params?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'aim',version:'2.0.0'},instructions:instructions()}});
  else if(m.method==='tools/list')out({id:m.id,result:{tools}});
  else if(m.method==='tools/call'){try{const r=await call(m.params.name,m.params.arguments||{});out({id:m.id,result:{content:[{type:'text',text:JSON.stringify(r)}],isError:!!r.error}});}catch(e){out({id:m.id,result:{content:[{type:'text',text:String(e.message)}],isError:true}});}}
  else if(m.method==='ping')out({id:m.id,result:{}});
  else out({id:m.id,error:{code:-32601,message:'method not found'}});}});
