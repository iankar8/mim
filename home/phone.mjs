// Phone approvals, home side. A phone holds a passkey; every decision it sends is verified here (WebAuthn, ES256) and bound to one message id + a one-time nonce.
// The relay only carries AES-GCM ciphertext; the key (k) and channel token live in the setup link's fragment and in this home's secret store.
import {createHash,createPublicKey,verify,randomBytes,webcrypto} from 'node:crypto';
const b64u=b=>Buffer.from(b).toString('base64url'),sha=s=>createHash('sha256').update(s).digest();
async function aesKey(k){return webcrypto.subtle.importKey('raw',Buffer.from(k,'base64url'),'AES-GCM',false,['encrypt','decrypt']);}
export async function seal(k,obj){const iv=randomBytes(12),ct=Buffer.from(await webcrypto.subtle.encrypt({name:'AES-GCM',iv},await aesKey(k),Buffer.from(JSON.stringify(obj))));return b64u(Buffer.concat([iv,ct]));}
export async function open(k,blob){const u=Buffer.from(blob,'base64url');return JSON.parse(Buffer.from(await webcrypto.subtle.decrypt({name:'AES-GCM',iv:u.subarray(0,12)},await aesKey(k),u.subarray(12))).toString());}
export function verifyDecision(d,cred,rpId,origin){try{
  const cd=Buffer.from(d.clientData,'base64url'),ad=Buffer.from(d.authData,'base64url'),sig=Buffer.from(d.sig,'base64url'),c=JSON.parse(cd.toString());
  if(c.type!=='webauthn.get'||c.origin!==origin)return 'bad_origin';
  if(c.challenge!==b64u(sha(d.id+'|'+d.verdict+'|'+d.nonce)))return 'bad_challenge';
  if(ad.length<37||!ad.subarray(0,32).equals(sha(rpId)))return 'bad_rp';
  if(!(ad[32]&1)||!(ad[32]&4))return 'no_user_verification';
  const n=ad.readUInt32BE(33);if(n!==0&&n<=(cred.count||0))return 'replayed_counter';
  const pub=createPublicKey({key:Buffer.from(cred.pub,'base64url'),format:'der',type:'spki'});
  if(!verify('sha256',Buffer.concat([ad,sha(cd)]),pub,sig))return 'bad_signature';cred.count=n;return null;}catch{return 'malformed';}}
export function phoneChannel({relay,store,getHome,held,decide,log,every=4000}){
  let cfg=null,loadFailed=false,busy=false,lastSaved='';
  const tryLoad=()=>{
    try{cfg=store.get();lastSaved=cfg?JSON.stringify(cfg):'';loadFailed=false;}
    catch(e){loadFailed=true;log?.({outcome:'phone_store_error',error:String(e?.message||e).slice(0,120)});}
  };
  tryLoad();
  const save=()=>{const j=JSON.stringify(cfg);if(j===lastSaved)return;store.set(cfg);lastSaved=j;};const origin=new URL(relay).origin,rpId=new URL(relay).hostname;
  const call=(p,b)=>getHome().api(p,b);
  async function put(o){await call('/v2/chan/put?chan='+cfg.chan,{blob:await seal(cfg.k,o)});}
  async function tick(){if(loadFailed)tryLoad();if(!cfg||busy)return;busy=true;try{
    const {msgs}=await call('/v2/chan/get?chan='+cfg.chan+'&after='+(cfg.after||0));
    for(const m of msgs){cfg.after=m.seq;let o;try{o=await open(cfg.k,m.blob);}catch{log({outcome:'phone_rejected',reason:'undecryptable'});continue;}
      if(o.type==='enroll'){if(cfg.cred){log({outcome:'phone_rejected',reason:'already_enrolled'});continue;}
        if(typeof o.cred_id!=='string'||typeof o.pub!=='string'){log({outcome:'phone_rejected',reason:'bad_enroll'});continue;}
        cfg.cred={id:o.cred_id,pub:o.pub,count:0};save();log({outcome:'phone_enrolled'});await put({type:'enrolled'});}
      else if(o.type==='decision'){const ok=cfg.cred&&cfg.nonces?.[o.id]&&cfg.nonces[o.id]===o.nonce&&['approve','decline'].includes(o.verdict);
        const why=!ok?'unknown_item_or_nonce':verifyDecision(o,cfg.cred,rpId,origin);
        if(why){log({id:o.id,outcome:'phone_decision_rejected',reason:why});continue;}
        delete cfg.nonces[o.id];(cfg.done??={})[o.id]=1;save();const r=await decide(o.id,o.verdict,'phone');log({id:o.id,outcome:'phone_decision',verdict:o.verdict,applied:r?.[0]===200});
        if(cfg.pushed?.[o.id]){delete cfg.pushed[o.id];await put({type:'cleared',id:o.id});}}}
    if(cfg.cred){cfg.pushed??={};cfg.nonces??={};const now=held();
      for(const h of now){if(cfg.pushed[h.id]||cfg.done?.[h.id])continue;const nonce=randomBytes(16).toString('hex');cfg.nonces[h.id]=nonce;cfg.pushed[h.id]=1;
        await put({type:'item',id:h.id,nonce,flagged:!!h.flagged,file:h.file||null,
          title:h.kind==='outgoing'?'Send to @'+h.to+'?':'@'+h.from+' messaged your '+h.to+' agent',
          body:h.kind==='outgoing'?'Your agent wants to send this. Nothing leaves until you approve.':(h.flagged?'This looks like it is trying to instruct your agent. Decline unless you know the sender.':'Approve to let your agent reply. Nothing is sent until you do.'),at:Date.now()});}
      for(const id of Object.keys(cfg.pushed))if(!now.some(h=>h.id===id)){delete cfg.pushed[id];delete cfg.nonces[id];await put({type:'cleared',id});}
      save();}
  }catch(e){log({outcome:'phone_poll_error',error:String(e.message).slice(0,100)});}finally{busy=false;}}
  const timer=setInterval(tick,every);
  return {state:()=>cfg?{enrolled:!!cfg.cred}:null,
    async enroll(){if(cfg)await this.revoke();const chan=b64u(randomBytes(18)),token=b64u(randomBytes(24)),k=b64u(randomBytes(32));
      await call('/v2/chan/create',{chan,token_hash:sha(token).toString('hex')});cfg={chan,token,k,after:0,pushed:{},nonces:{},cred:null};save();
      return relay.replace(/\/$/,'')+'/approve#c='+chan+'&t='+token+'&k='+k;},
    async revoke(){if(!cfg)return;try{await call('/v2/chan/delete',{chan:cfg.chan});}catch{}cfg=null;lastSaved='';store.del();log({outcome:'phone_revoked'});},tick,stop:()=>clearInterval(timer)};}
