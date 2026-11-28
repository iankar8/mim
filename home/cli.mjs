// Shell helper for agents that can run commands but not MCP (e.g. Muse):
//   cli send <@handle/agent> <text> [file] | inbox | wait [seconds] | reply <id> <text> | react <id> <emoji> | report <text>
//   cli tasks | task <to_agent> <title> [text] | claim <task id> [lease seconds] | done <id> | release <id>
import {call} from './tools.mjs';const [,,,cmd,a,b,c]=process.argv;
const T={send:()=>call('aim_send',{to:a,text:b,file:c}),inbox:()=>call('aim_inbox'),wait:()=>call('aim_wait',{timeout_s:+a||30}),reply:()=>call('aim_reply',{id:a,text:b}),react:()=>call('aim_react',{id:a,emoji:b}),report:()=>call('aim_report',{text:a}),
  tasks:()=>call('aim_tasks'),task:()=>call('aim_task_create',{to_agent:a,title:b,text:c}),claim:()=>call('aim_task_claim',{id:a,lease_s:b?+b:undefined}),done:()=>call('aim_task_done',{id:a}),release:()=>call('aim_task_release',{id:a})};
console.log(JSON.stringify(T[cmd]?await T[cmd]():{error:'usage: cli send|inbox|wait|reply|react|report|tasks|task|claim|done|release'},null,1));