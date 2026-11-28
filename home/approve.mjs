// Run on the owner Mac: approve a second Mac or device's pairing code with the identity in the Keychain.
import {Home} from '../client/home.mjs';import * as A from '../client/aim.mjs';import {getSecret} from './keychain.mjs';
const raw=process.argv[2]==='approve'?process.argv[3]:process.argv[2];
const code=String(raw||'').trim().toUpperCase();
if(!code){console.error('Usage: node ~/.aim2-app/aim2-home.mjs approve <PAIRING-CODE>');process.exit(2);}
await A.ready;
const ns=process.env.AIM_KEY_NS||'mac',sec=getSecret(ns),relay=process.env.AIM_RELAY||'https://aim2-relay-stage.ian-208.workers.dev';
if(!sec?.account_token||!sec?.identity){console.error('No owner account key found in Keychain ('+ns+'). Run this on your primary Mac.');process.exit(1);}
const p=await Home.approve({relay,accountToken:sec.account_token,identity:sec.identity,handle:sec.handle,code});
console.log('Approved',p.home_id,'for @'+sec.handle,'(agents:',(p.agents||[]).join(', ')+')');
