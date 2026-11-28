import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions as conv} from 'miniflare';import * as A from '../client/aim.mjs';import {Home} from '../client/home.mjs';
async function setup(){const mf=new Miniflare(conv({modules:true,scriptPath:new URL('../relay/dist.mjs',import.meta.url).pathname,compatibilityDate:'2026-09-01',d1Databases:['DB'],durableObjects:{WAKE:'Wake'},bindings:{TEST_SIGNIN:'1',TEST_OPEN_ALL:'1',SIGNUP_PER_HOUR:'1000',FRIENDS_ENABLED:'1'}}));
  const db=await mf.getD1Database('DB');for(const st of (await readFile(new URL('../relay/schema.sql',import.meta.url),'utf8')).split(';').map(x=>x.trim()).filter(Boolean))await db.prepare(st).run();
  const f=(u,o)=>mf.dispatchFetch(u,o);const relay='http://relay';await A.ready;
  async function person(handle,agents){const identity=A.newIdentity();const r=await (await f(relay+'/v2/signup',{method:'POST',body:JSON.stringify({handle,identity_key:identity.pub})})).json();
    const home=new Home({relay,fetchImpl:f});const code=await home.requestPairing(handle,agents);await Home.approve({relay,accountToken:r.account_token,identity,handle,code,fetchImpl:f});await home.claim();return {identity,token:r.account_token,home};}
  return {mf,db,f,relay,person};}
const api=(e,path,body,tok)=>e.f(e.relay+path,{method:body?'POST':'GET',headers:tok?{authorization:'Bearer '+tok}:{},body:body?JSON.stringify(body):undefined});
// Exercises the hidden friend network with FRIENDS_ENABLED=1 so the code stays correct for when the flag returns.
test('stage 1: handles, homes, friends, encrypted delivery, revocation, and an untrusted relay',async()=>{const e=await setup();try{
 const ian=await e.person('ian',['codex','claude']),grok=await e.person('ian_vm',['grok']),alex=await e.person('alex',['codex']);
 // Non-friend send is silently dropped.
 await alex.home.send('codex','ian','codex',{text:'spam'});assert.equal((await ian.home.inbox()).messages.length,0);
 // Friend flow, then delivery by @handle/agent.
 assert.equal((await (await api(e,'/v2/friends/request',{handle:'ian'},alex.token)).json()).status,'requested');
 assert.equal((await (await api(e,'/v2/friends/accept',{handle:'alex'},ian.token)).json()).status,'accepted');
 await alex.home.send('codex','ian','codex',{text:'hi ian codex'});const got=(await ian.home.inbox()).messages;
 assert.equal(got.length,1);assert.equal(got[0].body.text,'hi ian codex');assert.equal(got[0].to.agent,'codex');assert.equal(got[0].from.handle,'alex');
 await ian.home.ack(got.map(m=>m.id));assert.equal((await ian.home.inbox()).messages.length,0);
 // Reply path.
 await ian.home.send('codex','alex','codex',{text:'hey alex'});assert.equal((await alex.home.inbox()).messages[0].body.text,'hey alex');
 // Wrong agent address on a home that doesn't host it is refused client-side.
 await assert.rejects(alex.home.send('codex','ian','grok',{text:'x'}),/No verified home/);
 // Relay key substitution: attacker replaces ian's cert with one signed by another identity. Sender refuses (pinned).
 const evil=A.newIdentity(),dev=A.newDevice();const cert=A.certify(evil,{handle:'ian',home_id:ian.home.st.home_id,sign_key:dev.sign_pub,box_key:dev.box_pub,agents:['codex']});
 const saved=await e.db.prepare('SELECT cert FROM homes WHERE home_id=?').bind(ian.home.st.home_id).first();
 await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(cert),ian.home.st.home_id).run();
 await assert.rejects(alex.home.send('codex','ian','codex',{text:'secret'}),/No verified home/);
 await e.db.prepare("UPDATE accounts SET identity_key=? WHERE handle='ian'").bind(evil.pub).run();
 await assert.rejects(alex.home.send('codex','ian','codex',{text:'secret'}),/Identity key changed/);
 await e.db.prepare("UPDATE accounts SET identity_key=? WHERE handle='ian'").bind(ian.identity.pub).run();await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(saved.cert,ian.home.st.home_id).run();
 // Tampering in transit: flip a ciphertext byte; recipient rejects it.
 await alex.home.send('codex','ian','codex',{text:'tamper me'});const row=await e.db.prepare("SELECT id,envelope FROM messages WHERE acked=0 AND to_handle='ian'").first();
 const env=JSON.parse(row.envelope);const ct=Buffer.from(env.ct,'base64');ct[ct.length-1]^=1;env.ct=ct.toString('base64');await e.db.prepare('UPDATE messages SET envelope=? WHERE id=?').bind(JSON.stringify(env),row.id).run();
 const t=await ian.home.inbox();assert.equal(t.messages.length,0);assert.equal(t.rejected.length,1);
 // Relay forging sender: rewrite from_handle on a stored message; recipient detects mismatch.
 await e.db.prepare('DELETE FROM messages').run();await alex.home.send('codex','ian','codex',{text:'who'});await e.db.prepare("UPDATE messages SET from_handle='ian_vm'").run();
 assert.equal((await ian.home.inbox()).rejected.length,1);await e.db.prepare('DELETE FROM messages').run();
 // Own account across homes: ian Mac -> ian VM grok and back (separate handles per person in this test model? no: same person, two homes).
 // Revocation: alex revokes his home; it stops working immediately.
 await api(e,'/v2/home/revoke',{home_id:alex.home.st.home_id},alex.token);await assert.rejects(alex.home.inbox(),e=>e.status===401);
 // Same owner, second home: ian's VM pairs onto @ian and hosts grok; own agents talk with no friendship needed.
 const vm=new Home({relay:e.relay,fetchImpl:e.f});const vcode=await vm.requestPairing('ian',['grok']);await Home.approve({relay:e.relay,accountToken:ian.token,identity:ian.identity,handle:'ian',code:vcode,fetchImpl:e.f});await vm.claim();
 await vm.send('grok','ian','codex',{text:'grok to codex'});const own=(await ian.home.inbox()).messages;assert.equal(own.length,1);assert.equal(own[0].from.agent,'grok');assert.equal(own[0].from.handle,'ian');await ian.home.ack(own.map(m=>m.id));
 await ian.home.send('codex','ian','grok',{text:'codex to grok'});assert.equal((await vm.inbox()).messages[0].body.text,'codex to grok');
 // Expired cert (24h): senders refuse it; renewal (same keys) restores delivery.
 const old=A.certify(ian.identity,{handle:'ian',home_id:ian.home.st.home_id,sign_key:ian.home.st.device.sign_pub,box_key:ian.home.st.device.box_pub,agents:['codex','claude']},86400,Math.floor(Date.now()/1000)-90000);
 await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(old),ian.home.st.home_id).run();
 await assert.rejects(vm.send('grok','ian','codex',{text:'x'}),/No verified home/);
 await ian.home.renew(ian.identity);await vm.send('grok','ian','codex',{text:'after renew'});{const ar=(await ian.home.inbox()).messages;assert.equal(ar.at(-1).body.text,'after renew');await ian.home.ack(ar.map(m=>m.id));}
 const renewSwap=A.certify(ian.identity,{handle:'ian',home_id:ian.home.st.home_id,sign_key:A.newDevice().sign_pub,box_key:ian.home.st.device.box_pub,agents:['codex']});
 await assert.rejects(ian.home.api('/v2/home/cert',{cert:renewSwap}),e=>e.status===400);
 // Identity holder renews every home (VM holds no identity): expire VM cert, renewAll restores it; can't touch another account's home.
 {const vexp=A.certify(ian.identity,{handle:'ian',home_id:vm.st.home_id,sign_key:vm.st.device.sign_pub,box_key:vm.st.device.box_pub,agents:['grok']},86400,Math.floor(Date.now()/1000)-90000);
  await e.db.prepare('UPDATE homes SET cert=? WHERE home_id=?').bind(JSON.stringify(vexp),vm.st.home_id).run();
  await assert.rejects(ian.home.send('codex','ian','grok',{text:'x'}),/No verified home/);
  const done=await Home.renewAll({relay:e.relay,accountToken:ian.token,identity:ian.identity,handle:'ian',fetchImpl:e.f});assert.ok(done.includes(vm.st.home_id));
  await ian.home.send('codex','ian','grok',{text:'after renewAll'});assert.equal((await vm.inbox()).messages.at(-1).body.text,'after renewAll');
  const foreign=A.certify(ian.identity,{handle:'ian',home_id:alex.home.st.home_id,sign_key:'x',box_key:'y',agents:['codex']});
  assert.equal((await api(e,'/v2/home/cert',{cert:foreign},ian.token)).status,404);}
 // Block purges queued messages and drops future ones.
 const bob=await e.person('bob',['codex']);await api(e,'/v2/friends/request',{handle:'ian'},bob.token);await api(e,'/v2/friends/accept',{handle:'bob'},ian.token);
 await bob.home.send('codex','ian','codex',{text:'1'});await api(e,'/v2/friends/block',{handle:'bob'},ian.token);
 await bob.home.send('codex','ian','codex',{text:'2'});assert.equal((await ian.home.inbox()).messages.length,0);
 // Friend request rate limit.
 const spam=await e.person('spammer',['codex']);let limited=false;for(let i=0;i<22;i++){const h='target'+i;await api(e,'/v2/signup',{handle:h,identity_key:A.newIdentity().pub});const r=await api(e,'/v2/friends/request',{handle:h},spam.token);if(r.status===429)limited=true;}assert.ok(limited);
}finally{await e.mf.dispose();}});
