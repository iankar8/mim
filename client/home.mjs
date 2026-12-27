// Home: holds device keys, pairs, renews its certificate, sends and receives for local agents.
import * as A from './aim.mjs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
const closedSocket=new Set(['ECONNRESET','EPIPE','UND_ERR_SOCKET','ERR_STREAM_PREMATURE_CLOSE']);
const transportErrors=new Set([
  ...closedSocket,'ECONNABORTED','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','ENOTFOUND',
  'EHOSTDOWN','EADDRNOTAVAIL','EHOSTUNREACH','ENETUNREACH','ENETDOWN','ENETRESET','UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'
]);
const transportCode=e=>e?.code??e?.cause?.code;
const retryLookup=e=>e?.status===408||e?.status===429||(e?.status>=500&&e.status<600)||transportErrors.has(transportCode(e));
function otherSenders(snapshot,page,blocked,batch){
  let extra=snapshot?.others,ids=snapshot?.ids;
  // A relay can roll back between the GET and the optional POST.
  if(extra===undefined&&ids===undefined&&blocked.size===1&&snapshot?.other&&
     Array.isArray(snapshot.held)&&snapshot.held.length>=100&&snapshot.held.length<=199){
    extra=[snapshot.other];
    ids=snapshot.held.toSpliced(100,0,snapshot.other.id);
  }else if(!batch||snapshot?.other!==undefined||snapshot?.held!==undefined)return null;
  // The two reads can race another client or expiry. Only extend the exact
  // page we deferred, and never let an extra ACK target an ID in that page.
  if(!Array.isArray(extra)||!extra.length||extra.length>20||!Array.isArray(ids)||ids.length<100+extra.length||ids.length>200||
     !page.every((m,i)=>m.id===ids[i])||ids.some(id=>typeof id!=='string'||id.length>80||id.includes(':'))||
     new Set(ids).size!==ids.length)return null;
  let position=99,bytes=0,previous=page.at(-1)?.created_at;
  for(const next of extra){
    position=ids.indexOf(next?.id,position+1);
    if(position<0||!next.id||
       typeof next.from_handle!=='string'||!/^[a-z0-9_]{3,30}$/.test(next.from_handle)||
       blocked.has(next.from_handle)||next.from_handle!==extra[0].from_handle||
       typeof next.from_home!=='string'||!next.from_home||typeof next.to_agent!=='string'||!next.to_agent||
       typeof next.envelope?.ct!=='string'||!next.envelope.ct)return null;
    if(snapshot.others&&(!Number.isFinite(next.created_at)||next.created_at<previous))return null;
    previous=next.created_at;
    if(extra.length>1&&(bytes+=Buffer.byteLength(JSON.stringify(next.envelope)))>65536)return null;
  }
  return {extra,ids};
}
export class Home{
  constructor({relay,state={},save=()=>{},fetchImpl=fetch}){this.relay=relay;this.st=state;this.save=save;this.f=fetchImpl;this.pins=new A.Pins(state.pins||(state.pins={}));}
  async api(path,body,token=this.st.home_token,signal,onHeaders){const r=await this.f(this.relay+path,{method:body?'POST':'GET',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined,signal,onHeaders});
    // Native fetch returns at headers. The Node transport can also report
    // them earlier via onHeaders, even when a broken body rejects the fetch.
    onHeaders?.(r.status,r.headers);
    const j=await r.json().catch(e=>{
      // Native fetch can lose the connection after returning the headers.
      if(r.ok&&path.startsWith('/v2/identity/')&&transportErrors.has(transportCode(e)))throw e;
      return {};
    });if(!r.ok){const e=new Error(j?.error||('HTTP '+r.status));e.status=r.status;throw e;}return j;}
  async requestPairing(handle,agents){await A.ready;this.st.device=A.newDevice();this.st.handle=handle;this.st.agents=agents;
    const r=await this.api('/v2/pair/request',{handle,sign_key:this.st.device.sign_pub,box_key:this.st.device.box_pub,agents});Object.assign(this.st,{code:r.code,home_id:r.home_id});this.save(this.st);return r.code;}
  async claim(){const r=await this.api('/v2/pair/claim',{code:this.st.code,home_id:this.st.home_id},null);this.st.home_token=r.home_token;delete this.st.code;this.save(this.st);return r;}
  // Approver side (identity holder): verify the pending request matches what the user sees, then certify.
  static async approve({relay,accountToken,identity,handle,code,fetchImpl=fetch}){const h=new Home({relay,fetchImpl});
    const p=await h.api('/v2/pair/pending?code='+encodeURIComponent(code),null,accountToken);
    const cert=A.certify(identity,{handle,home_id:p.home_id,sign_key:p.sign_key,box_key:p.box_key,agents:p.agents});await h.api('/v2/pair/approve',{code,cert},accountToken);return p;}
  async renew(identity){const id=await this.api('/v2/identity/'+this.st.handle);const mine=id.homes.find(x=>x.home_id===this.st.home_id);
    const cert=A.certify(identity,{handle:this.st.handle,home_id:this.st.home_id,sign_key:this.st.device.sign_pub,box_key:this.st.device.box_pub,agents:this.st.agents});return this.api('/v2/home/cert',{cert});}
  // Identity holder renews every home on the account, keeping each home's keys and agents (signature must already be ours).
  static async renewAll({relay,accountToken,identity,handle,fetchImpl=fetch,agentsFor={}}){const h=new Home({relay,fetchImpl});
    let homes=[];
    try{const res=await h.api('/v2/homes?include_certs=1',null,accountToken);
      if(Array.isArray(res?.homes)&&res.homes.every(x=>x.cert!==undefined)){homes=res.homes;}
      else{const id=await h.api('/v2/identity/'+handle);const od=new Set((res?.homes||[]).filter(x=>x.on_demand).map(x=>x.home_id));homes=(id.homes||[]).map(x=>({...x,on_demand:od.has(x.home_id)}));}
    }catch{const id=await h.api('/v2/identity/'+handle);homes=id.homes||[];}
    const out=[];
    for(const x of homes){const p=x.cert?.payload;if(!p||!A.verify(identity.pub,x.cert)||p.handle!==handle)continue;
      const prevTtl=(typeof p.expires_at==='number'&&typeof p.not_before==='number')?(p.expires_at-p.not_before-60):0;
      const ttl=(x.on_demand||prevTtl>=30*86400)?Math.max(30*86400,prevTtl):86400;
      const cert=A.certify(identity,{handle,home_id:p.home_id,sign_key:p.sign_key,box_key:p.box_key,agents:agentsFor[p.home_id]||p.agents},ttl);await h.api('/v2/home/cert',{cert},accountToken);out.push(p.home_id);}return out;}
  async send(fromAgent,toHandle,toAgent,body,id='m_'+crypto.randomUUID().replaceAll('-','')){await A.ready;
    const rec=await A.resolve(p=>this.api(p),this.pins,toHandle,toAgent==='me'?'*':toAgent);this.save(this.st);
    const from={handle:this.st.handle,agent:fromAgent,home:this.st.home_id},to={handle:toHandle,agent:toAgent};
    const targetIds=new Set(rec.homes.map(h=>h.home_id));
    const copies=rec.homes.map(h=>({to_home:h.home_id,envelope:A.seal(this.st.device,from,to,h.cert.payload.box_key,body)}));
    const r=await this.api('/v2/send',{id,to_handle:toHandle,to_agent:toAgent,owner_direct:fromAgent==='me',copies});
    const isSt=String(id||'').startsWith('st_')||String(body?.text||'').startsWith('AIM self-test');
    if(!isSt&&toHandle===this.st.handle&&toAgent!=='me'&&!body?.receipt&&!body?.task&&!body?.reaction&&!body?._cc&&Array.isArray(rec.allHomes)){
      const UI_AGENTS=new Set(['codex','claude','opencode','agy','web']);
      const ccHomes=rec.allHomes.filter(h=>{
        if(targetIds.has(h.home_id)||h.home_id===this.st.home_id)return false;
        const ags=h.cert?.payload?.agents||[];
        return ags.length>1||ags.some(a=>UI_AGENTS.has(a));
      });
      if(ccHomes.length){
        const ccTo={handle:toHandle,agent:'me'},ccBody={_cc:{id,to:toAgent,text:body?.text,in_reply_to:body?.in_reply_to}};
        const ccCopies=ccHomes.map(h=>({to_home:h.home_id,envelope:A.seal(this.st.device,from,ccTo,h.cert.payload.box_key,ccBody)}));
        await this.api('/v2/send',{id:'cc_'+id,to_handle:toHandle,to_agent:'me',copies:ccCopies}).catch(()=>{});}}
    return {id,...r};}
  async inbox({signal,onPage}={}){
    await A.ready;
    let backoff=false,extraDeadline;
    const observeHeaders=(status,headers)=>{
      if(status===429||headers?.['retry-after']!=null||
         (typeof headers?.get==='function'&&headers.get('retry-after')!=null))backoff=true;
    };
    // Keep cancellation local to this poll, including the one socket retry.
    // A transport can report a reset or return a late body after cancellation.
    const read=async (path,body)=>{
      const active=signal??extraDeadline;
      active?.throwIfAborted();
      try{return await this.api(path,body,undefined,active,observeHeaders);}
      finally{active?.throwIfAborted();}
    };
    const res=await read('/v2/inbox');let messages=Array.isArray(res?.messages)?res.messages:[];const out=[],bad=[];
    // Reuse a sender's directory only within this poll. Bound staleness if other
    // lookups stall, and verify the pin and the specific home's cert on every hit.
    const identities=new Map();
    // Leave these IDs on the relay. A new poll gets a fresh attempt for each sender.
    const unavailable=new Set(),deferred=[];
    let retriedSocket=false;
    const lookup=async handle=>{
      const path='/v2/identity/'+handle;
      try{return await read(path);}
      catch(e){
        // Recover one stale keep-alive socket without doubling requests for a
        // page of distinct senders during a widespread outage.
        if(backoff||e.status===429||retriedSocket||!closedSocket.has(transportCode(e)))throw e;
        retriedSocket=true;
        return read(path);
      }
    };
    const lastMessage=new Map(messages.map(m=>[m.from_handle,m]));
    const inboxHomes=new Set(messages.map(m=>m.from_home));
    const verifiedHome=(id,m)=>{
      if(this.pins.check(m.from_handle,id.identity_key)==='changed')throw new Error('sender identity changed');
      const h=id.homes.find(x=>x?.home_id===m.from_home);
      return h&&A.checkCert(id.identity_key,m.from_handle,h.cert)?h:null;
    };
    const order=messages.map((_,i)=>i);
    // A legacy relay never advertises this read. Deliver alerts and warnings
    // promptly, even if another request would stall until the poll deadline.
    const batch=res?.can_read_batch===true&&lastMessage.size<=2;
    const canReadOther=(batch||(res?.can_read_other===true&&lastMessage.size===1))&&messages.length===100&&
      !res.delivery_alerts?.length&&!res.cert_warning;
    let grouped=false,queued;
    const page=(opened,rejected,pending)=>({
      messages:opened.filter(Boolean),rejected:rejected.filter(Boolean),deferred:pending,
      cert_warning:res?.cert_warning||null,delivery_alerts:Array.isArray(res?.delivery_alerts)?res.delivery_alerts:[]
    });
    // The daemon can take one synchronous snapshot after aborting a stalled
    // poll. A later sender group may have opened rows beyond the first hole.
    // Leave that entire suffix for a fresh poll, including any known replays.
    onPage?.(()=>{
      if(queued)return page([],[],queued);
      const ids=messages.map(m=>m.id);
      let end=0;
      // An ambiguous ID could ACK an unfinished row. Keep the whole page then.
      if(ids.every(id=>typeof id==='string')&&new Set(ids).size===ids.length){
        while(end<ids.length&&(out[end]||bad[end]))end++;
      }
      return page(out.slice(0,end),bad.slice(0,end),ids.slice(end));
    });
    for(let pos=0;;pos++){
      if(pos===order.length){
        if(pos!==100||!canReadOther||backoff||out.length||bad.length)break;
        // One-shot has no enclosing deadline. Bound the entire optional
        // path, including the directory read and any remaining socket retry.
        if(!signal)extraDeadline=AbortSignal.timeout(2000);
        const body=batch?{other_sender:true,batch:true}:{other_sender:true};
        const snapshot=await read('/v2/inbox',body).catch(()=>{signal?.throwIfAborted();});
        const extension=!backoff&&otherSenders(snapshot,messages,unavailable,batch);
        if(!extension)break;
        queued=extension.ids;
        for(const next of extension.extra){
          lastMessage.set(next.from_handle,next);
          inboxHomes.add(next.from_home);
          order.push(order.length);
        }
        messages=messages.concat(extension.extra);
      }
      const i=order[pos],m=messages[i];
      if(unavailable.has(m.from_handle)){deferred[i]=m.id;continue;}
      try{
      const cached=identities.get(m.from_handle);
      const last=lastMessage.get(m.from_handle)===m;
      if(last)identities.delete(m.from_handle);
      // A cache hit skips network I/O. Let the daemon service other work between opens.
      if(cached){await yieldToEventLoop();signal?.throwIfAborted();if(extraDeadline?.aborted)break;}
      let h=cached&&performance.now()<cached.until&&verifiedHome(cached.id,m);
      // A slow certificate check can cross the deadline before the envelope opens.
      if(h&&performance.now()>=cached.until)h=null;
      if(!h){
        // Do not start another optional lookup on a stale or incomplete
        // directory. Leave the rest of this sender in order for a fresh poll.
        if(queued&&i>100)break;
        if(cached&&!last&&!grouped&&performance.now()>=cached.until){
          // Avoid repeated directory misses when lookups for other senders outlive the cache.
          // Keep rows in order per sender. Return results in their original page positions.
          const batches=Map.groupBy(order.slice(i),j=>messages[j].from_handle);
          order.splice(i,order.length-i,...[...batches.values()].flat());
          grouped=true;
        }
        identities.delete(m.from_handle);
        let id;
        try{id=await lookup(m.from_handle);}
        catch(e){
          if(extraDeadline?.aborted)break;
          if(signal?.aborted||!retryLookup(e))throw e;
          if(e.status===429)backoff=true;
          unavailable.add(m.from_handle);
          deferred[i]=m.id;
          continue;
        }
        h=verifiedHome(id,m);
        if(!h)throw new Error('sender home not verified');
        // Skip one-off senders and retain only homes represented in this page.
        if(!last){
          const homes=id.homes.filter(x=>inboxHomes.has(x?.home_id));
          // Limit reuse to a short burst. Hits must not extend this revocation window.
          identities.set(m.from_handle,{id:{identity_key:id.identity_key,homes},until:performance.now()+200});
        }
      }
      const p=A.open(this.st.device,m.envelope,h.cert.payload.sign_key);if(p.from.handle!==m.from_handle||p.from.home!==m.from_home||p.to.agent!==m.to_agent||p.to.handle!==this.st.handle)throw new Error('routing mismatch');
      out[i]={id:m.id,from:p.from,to:p.to,body:p.body,sent_at:p.sent_at};
    }catch(e){
      // Abort the page. Rejected rows are acknowledged by the caller.
      signal?.throwIfAborted();
      bad[i]={id:m.id,from_handle:m.from_handle,from_home:m.from_home,error:e.message};
    }}
    signal?.throwIfAborted();
    this.save(this.st);
    if(extraDeadline?.aborted)return page([],[],messages.slice(0,100).map(m=>m.id));
    if(queued){
      const finished=new Set(out.concat(bad).filter(Boolean).map(m=>m.id));
      return page(out,bad,queued.filter(id=>!finished.has(id)));
    }
    // Skip holes in the original page order without dropping an empty deferred ID.
    return page(out,bad,deferred.filter(()=>true));}
  async attach(toHandle,name,bytes){await A.ready;const L=A.lockFile(bytes);const r=await this.f(this.relay+'/v2/blob?to='+toHandle,{method:'POST',headers:{authorization:'Bearer '+this.st.home_token,'content-type':'application/octet-stream'},body:L.cipher});
    const j=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(j.error||'HTTP '+r.status);e.status=r.status;throw e;}return {blob:j.blob,name:String(name).slice(0,120),size:L.size,sha256:L.sha256,key:L.key,nonce:L.nonce};}
  async fetchFile(att){await A.ready;const r=await this.f(this.relay+'/v2/blob/'+att.blob,{headers:{authorization:'Bearer '+this.st.home_token}});if(!r.ok){const e=new Error('download HTTP '+r.status);e.status=r.status;throw e;}return A.unlockFile(await r.arrayBuffer(),att);}
  ack(ids){return this.api('/v2/ack',{ids});}
}
