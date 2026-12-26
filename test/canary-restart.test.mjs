// A daemon restart must not re-ask the LLM if a real canary passed recently for the same CLI version;
// a failed, expired or other-version record must still canary at once.
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,chmodSync,readFileSync,existsSync,rmSync} from 'node:fs';import os from 'node:os';import path from 'node:path';
const T=mkdtempSync(path.join(os.tmpdir(),'aim-canrestart-'));mkdirSync(path.join(T,'bin'));mkdirSync(path.join(T,'home'));
const LOG=path.join(T,'calls.log');
writeFileSync(path.join(T,'bin','claude'),`#!/bin/sh
if [ "$1" = "--version" ]; then echo "\${FAKE_VER:-2.1.0 (Claude Code)}"; exit 0; fi
IN=$(cat); echo llm >> "${LOG}"
if [ -n "$FAKE_FAIL" ]; then echo '{"is_error":true,"result":"Not logged in · Please run /login"}'; exit 1; fi
N=$(printf '%s' "$IN" | grep -o 'number [0-9]*' | head -1 | grep -o '[0-9]*')
echo "{\\"is_error\\":false,\\"result\\":\\"$N\\",\\"usage\\":{}}"`);chmodSync(path.join(T,'bin','claude'),0o755);
process.env.PATH=path.join(T,'bin')+':'+process.env.PATH;process.env.AIM_HOME_DIR=path.join(T,'home');process.env.AIM_AGENTS='claude';
delete process.env.AIM_CANARY_EVERY_MS;
const SF=path.join(T,'home','canary-state.json');
const llmCalls=()=>existsSync(LOG)?readFileSync(LOG,'utf8').split('\n').filter(Boolean).length:0;
let gen=0;const boot=async()=>(await import('../home/adapters.mjs?restart='+(++gen))).adapters.claude; // fresh module = fresh in-memory canary cache, like a daemon restart
test.after(()=>rmSync(T,{recursive:true,force:true}));

test('restart reuses a recent canary pass for the same CLI version',async()=>{
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),1,'first boot runs one real canary');
  const rec=JSON.parse(readFileSync(SF,'utf8')).claude;assert.equal(rec.ok,true);assert.ok(rec.at>0&&rec.key);
  for(let i=0;i<4;i++)assert.equal(await (await boot()).health(),true);
  assert.equal(llmCalls(),1,'4 restarts within the canary interval send no LLM prompt');
});
test('a new CLI version, an expired pass or a saved failure canaries at once',async()=>{
  process.env.FAKE_VER='2.2.0 (Claude Code)';const n0=llmCalls();
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+1,'version change re-canaries');
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+1,'and the new pass is reused');
  const s=JSON.parse(readFileSync(SF,'utf8'));s.claude.at=Date.now()-6*3600e3-1000;writeFileSync(SF,JSON.stringify(s));
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n0+2,'expired pass re-canaries');
  process.env.FAKE_FAIL='1';
  assert.equal(await (await boot()).health(),true,'a fresh pass still answers from cache within the interval (same as a running daemon)');
  const s2=JSON.parse(readFileSync(SF,'utf8'));s2.claude.at=0;writeFileSync(SF,JSON.stringify(s2));
  assert.equal(await (await boot()).health(),false);const n1=llmCalls();assert.ok(n1>n0+2,'expired pass + broken agent fails');
  assert.equal(JSON.parse(readFileSync(SF,'utf8')).claude.ok,false,'failure is saved');
  delete process.env.FAKE_FAIL;
  assert.equal(await (await boot()).health(),true);assert.equal(llmCalls(),n1+1,'saved failure re-canaries on the next boot');
  delete process.env.FAKE_VER;
});
test('a pass stamped in the future (clock moved back) is not trusted',async()=>{
  const s=JSON.parse(readFileSync(SF,'utf8'));s.claude={...s.claude,ok:true,at:Date.now()+3600e3};writeFileSync(SF,JSON.stringify(s));
  const n0=llmCalls();await (await boot()).health();assert.equal(llmCalls(),n0+1);
});
