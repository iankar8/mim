// `node aim2-home.mjs once <cmd> ...`: one-shot MIM for on-demand agents (Grok Bot). See once-core.mjs for commands.
//   once inbox | once reply <id> <text> | once send @<you>/<agent> <text>
//   once task create <to_agent> "<title>" ["<text>"] | once task list | once task claim|done|release <id>
// Env: AIM_KEY_NS (secret name, default vm), AIM_HOME_DIR, AIM_AGENTS (first = this agent), AIM_RELAY.
import {runOnce} from './once-core.mjs';
const [,,,cmd,...args]=process.argv;const r=await runOnce(cmd,args);const code=r.code;delete r.code;console.log(JSON.stringify(r,null,1));if(code)process.exitCode=code;
