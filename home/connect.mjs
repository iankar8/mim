// One-paste connect for agents on their own computer (Grok Bot):
//   node aim2-home.mjs connect <code> [doorbell webhook URL]
// Registers the doorbell URL with the relay, pairs this computer with the owner's account (the owner's Mac approves automatically
// because it issued the code), and saves the keys locally. Env: AIM_KEY_NS (default vm), AIM_HOME_DIR, AIM_AGENTS (default grok), AIM_RELAY.
import {writeFileSync,mkdirSync} from 'node:fs';import path from 'node:path';import {randomBytes} from 'node:crypto';
import * as A from '../client/aim.mjs';import {Home} from '../client/home.mjs';import {getSecret,setSecret} from './keychain.mjs';import {httpFetch} from './net.mjs';
const RELAY=process.env.AIM_RELAY||'https://aim2-relay-stage.ian-208.workers.dev',DIR=process.env.AIM_HOME_DIR||path.join(process.env.HOME,'.aim2'),NS=process.env.AIM_KEY_NS||'vm',AGENT=(process.env.AIM_AGENTS||'grok').split(',')[0].trim();
const [,,,code,url]=process.argv,out=o=>console.log(JSON.stringify(o,null,1));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const isTransient=e=>!e?.status||e.status>=500||/fetch failed|econnreset|etimedout|enotfound|abort/i.test(String(e?.message||''));
async function claim(b){
  for(let attempt=0;attempt<5;attempt++){
    try{
      const r=await httpFetch(RELAY+'/v2/connect/claim',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code,...b}),signal:AbortSignal.timeout(15000)});
      const j=await r.json().catch(()=>({}));
      if(!r.ok){
        if(r.status===404)throw Object.assign(new Error('Setup code expired or unknown — click Start again in MIM to get a fresh 60-minute code.'),{status:404});
        throw Object.assign(new Error(j.error||('HTTP '+r.status)),{status:r.status});
      }
      return j;
    }catch(e){if(!isTransient(e)||attempt===4)throw e;await sleep(2000*(attempt+1));}
  }
}
try{if(!code)throw new Error('usage: connect <code> [doorbell webhook URL]');mkdirSync(DIR,{recursive:true,mode:0o700});await A.ready;
  const c=await claim(url?{url}:{});if(c.agent!==AGENT)throw new Error(`this code is for ${c.agent}, not ${AGENT}`);
  let sec=getSecret(NS);
  if(sec?.home?.home_token&&sec.handle===c.handle){out({ok:true,handle:c.handle,agent:AGENT,paired:'already',doorbell:!!url,next:'Your owner finishes in the MIM app'});process.exit(0);}
  const h=new Home({relay:RELAY,state:{},fetchImpl:httpFetch});const pair=await h.requestPairing(c.handle,[AGENT]);await claim({pair_code:pair});
  console.error('Waiting for the MIM app on the Mac to approve (up to 60 min)...');
  const maxPolls=+(process.env.AIM_CONNECT_MAX_POLLS||720),pollMs=+(process.env.AIM_CONNECT_POLL_MS||5000);
  for(let i=0;;i++){await sleep(pollMs);try{await h.claim();break;}catch(e){if((e.status===404||isTransient(e))&&i<maxPolls)continue;if(e.status===404)throw new Error('Timed out waiting for Mac approval (code expired) — click Start again in MIM for a fresh code.');throw e;}}
  sec={handle:c.handle,api_token:randomBytes(24).toString('hex'),home:h.st};setSecret(NS,sec);writeFileSync(path.join(DIR,'handle'),c.handle,{mode:0o600});
  out({ok:true,handle:c.handle,agent:AGENT,paired:true,doorbell:!!url,next:'Your owner pastes the doorbell key in the MIM app; then MIM sends you a test message'});
}catch(e){out({error:String(e.message).slice(0,220)});process.exitCode=1;}
