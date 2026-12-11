import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,chmodSync} from 'node:fs';import os from 'node:os';import path from 'node:path';
const T=mkdtempSync(path.join(os.tmpdir(),'aimerr-'));mkdirSync(path.join(T,'bin'));mkdirSync(path.join(T,'home'));
// Austin's real failure shape: claude -p --output-format json exits 1 with this JSON on stdout.
const AUSTIN='{"type":"result","subtype":"success","is_error":true,"duration_ms":125,"num_turns":0,"result":"Not logged in · Please run /login","session_id":"b7bac581-33f8-4ae6-a719-bf7b36c6c016","total_cost_usd":0,"api_error_status":null}';
writeFileSync(path.join(T,'bin','claude'),`#!/bin/sh
cat >/dev/null
case "$FAKE_MODE" in
  signin) echo '${AUSTIN}'; exit 1;;
  usage) echo '{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1795800000"}'; exit 1;;
  ok) echo '{"is_error":false,"result":"hello","usage":{}}';;
esac`);chmodSync(path.join(T,'bin','claude'),0o755);
process.env.PATH=path.join(T,'bin')+':'+process.env.PATH;process.env.AIM_HOME_DIR=path.join(T,'home');process.env.AIM_AGENTS='claude';
const {adapters,classifyAgentError,parseResetTime,redactDetails,buildSigninCommand,canaryInfo,markCanaryAlive}=await import('../home/adapters.mjs');
const msg={own:true,from:{handle:'austin',agent:'codex'},text:'hi'};
async function failWith(mode){process.env.FAKE_MODE=mode;try{await adapters.claude.run(msg);}catch(e){return e;}assert.fail('expected an error');}

test('Austin\'s not-signed-in output: plain copy, sign-in steps, no retry, no raw JSON in copy',async()=>{
  const c=classifyAgentError('claude',await failWith('signin'));
  assert.equal(c.code,'not_signed_in');assert.equal(c.retryable,false);
  assert.equal(c.copy,"Claude Code isn't signed in on this Mac.");assert.match(c.action.steps,/\/login/);
  assert.equal(c.action.label,'Sign in in Terminal');
  assert.match(buildSigninCommand('claude').command,/claude/);
  assert.match(buildSigninCommand('codex').command,/codex/);
  assert.throws(()=>buildSigninCommand('ghost'),/Unsupported agent/);
  assert.doesNotMatch(c.copy,/[{"]/);assert.ok(c.details.length<=300);
});
test('out of usage is not retried and offers Codex',async()=>{
  const c=classifyAgentError('claude',await failWith('usage'));
  assert.equal(c.code,'out_of_usage');assert.equal(c.retryable,false);assert.equal(c.action.label,'Use Codex instead');
  for(const msg of ["You've reached your 5-hour limit","You're out of extra usage","Weekly limit reached","insufficient_quota","exit 1 You've hit your Fable limit · resets 2am (America/Chicago)","You've hit your Fable limit · resets 2am (America/Chicago). Switch to another model."]){
    assert.equal(classifyAgentError('claude',new Error(msg)).code,'out_of_usage',msg);
  }
  markCanaryAlive('claude');
  assert.ok(canaryInfo('claude')?.at>0,'markCanaryAlive refreshes cached canary timestamp');
  // parseResetTime handles epoch, relative duration, and wall-clock reset times with IANA timezone
  const now=Date.UTC(2026,11,1,6,0,0); // midnight America/Chicago (UTC-6)
  const at2am=parseResetTime("You've hit your Fable limit · resets 2am (America/Chicago)",now);
  assert.equal(at2am,now+2*3600e3);
  assert.equal(parseResetTime('resets in 1h 30m',now),now+90*60e3);
  assert.equal(parseResetTime('Claude AI usage limit reached|1895800000',now),1895800000*1000);
});
test('other classes',()=>{
  assert.equal(classifyAgentError('claude',new Error('{"is_error":true,"result":"Failed to authenticate: OAuth token revoked. Please run /login."}'.replace('Please run /login.','Refresh needed.'))).code,'not_signed_in');
  assert.equal(classifyAgentError('claude',new Error('Run `claude setup-token` or set CLAUDE_CODE_OAUTH_TOKEN for headless auth')).code,'not_signed_in');
  assert.equal(classifyAgentError('claude',Object.assign(new Error('spawn claude ENOENT'),{code:'ENOENT'})).code,'not_installed');
  assert.equal(classifyAgentError('codex',new Error('exit ? signal SIGTERM (timed out or killed)')).code,'timeout');
  assert.equal(classifyAgentError('codex',new Error('fetch failed ENOTFOUND api.openai.com')).code,'network');
  const c502=classifyAgentError('codex',new Error('https://chatgpt.com/backend-api/codex/responses, cf-ray: a6139fbdff649d55-YYZ\nERROR: unexpected status 502 Bad Gateway'));
  assert.equal(c502.code,'network');assert.equal(c502.retryable,true);assert.match(c502.copy,/hiccup/);
  const c401=classifyAgentError('codex',new Error('https://chatgpt.com/backend-api/codex/responses, cf-ray: a6139fbdff649d55-YYZ\nERROR: unexpected status 401 Unauthorized'));
  assert.equal(c401.code,'not_signed_in');assert.equal(c401.retryable,false);
  const longErr='x'.repeat(280)+' cf-ray: abc-YYZ\nERROR: unexpected status 418 Teapot';
  assert.ok(redactDetails(longErr).startsWith('ERROR: unexpected status 418'),'details should preserve ERROR: line on verbose Codex stderr');
  const u=classifyAgentError('codex',new Error('weird thing'));assert.equal(u.code,'unknown');assert.equal(u.retryable,true);
});
test('details are redacted',()=>{
  const d=redactDetails('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456 sk-ant-api03-SECRETSECRETSECRET token=hunter2hunter2 /Users/austin/x');
  for(const leak of ['abcdefghijklmnopqrstuvwxyz123456','SECRETSECRETSECRET','hunter2hunter2','/Users/austin'])assert.ok(!d.includes(leak),leak);
});
