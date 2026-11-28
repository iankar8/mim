// Phone approval page, served by the relay. Items arrive encrypted with a key that only lives in the URL fragment (never sent to the relay).
export default String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MIM approvals</title>
<style>:root{color-scheme:light dark}body{font:16px/1.45 -apple-system,system-ui,sans-serif;margin:0;background:#f6f4ee;color:#1d1d1b}@media(prefers-color-scheme:dark){body{background:#151513;color:#eceae2}.c{background:#1f1f1c!important;border-color:#33332e!important}}
main{max-width:480px;margin:0 auto;padding:20px}h1{font-size:22px;margin:8px 0 4px}p{margin:6px 0;color:#6b6a63}.c{background:#fff;border:1px solid #e4e1d6;border-radius:14px;padding:14px;margin:12px 0}.c b{display:block;font-size:17px}.f{border-color:#b3261e!important}.f b::before{content:"Flagged: ";color:#b3261e}
button{font:600 16px system-ui;border:0;border-radius:10px;padding:12px 16px;margin:10px 8px 0 0;cursor:pointer}.a{background:#1f4f46;color:#fff}.d{background:transparent;border:1px solid #8884;color:inherit}button:disabled{opacity:.5}#s{font-size:14px;min-height:20px}</style></head><body><main>
<h1>MIM approvals</h1><p id="sub">Your agents ask here before anything leaves your account.</p><div id="setup" hidden><div class="c"><b>Set up this phone</b><p>Creates a passkey on this phone. Only decisions signed with it are accepted.</p><button class="a" id="go">Create passkey</button></div></div>
<div id="list"></div><p id="s" role="status"></p></main><script>
var S=null,items={},seq=0,K=null;try{S=JSON.parse(localStorage.getItem('aim')||'null')}catch(e){}
var q=new URLSearchParams(location.hash.slice(1));if(q.get('c')){S={c:q.get('c'),t:q.get('t'),k:q.get('k')};localStorage.setItem('aim',JSON.stringify(S));localStorage.removeItem('aimcred');history.replaceState(null,'',location.pathname)}
function st(t){document.getElementById('s').textContent=t}
function b64(u){var s='';u=new Uint8Array(u);for(var i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function ub(t){t=t.replace(/-/g,'+').replace(/_/g,'/');while(t.length%4)t+='=';var s=atob(t),u=new Uint8Array(s.length);for(var i=0;i<s.length;i++)u[i]=s.charCodeAt(i);return u}
async function key(){if(!K)K=await crypto.subtle.importKey('raw',ub(S.k),'AES-GCM',false,['encrypt','decrypt']);return K}
async function enc(o){var iv=crypto.getRandomValues(new Uint8Array(12)),ct=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv:iv},await key(),new TextEncoder().encode(JSON.stringify(o))));var r=new Uint8Array(12+ct.length);r.set(iv);r.set(ct,12);return b64(r)}
async function dec(t){var u=ub(t);return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:u.slice(0,12)},await key(),u.slice(12))))}
async function api(p,body){var r=await fetch(p,{method:body?'POST':'GET',headers:{authorization:'Bearer '+S.t,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}
async function put(o){return api('/v2/chan/put?chan='+encodeURIComponent(S.c),{blob:await enc(o)})}
function cred(){try{return JSON.parse(localStorage.getItem('aimcred')||'null')}catch(e){return null}}
function render(){var l=document.getElementById('list');l.textContent='';Object.keys(items).forEach(function(id){var it=items[id],c=document.createElement('div');c.className='c'+(it.flagged?' f':'');
 var b=document.createElement('b');b.textContent=it.title;var p=document.createElement('p');p.textContent=it.body+(it.file?' File: '+it.file+'.':'');c.appendChild(b);c.appendChild(p);
 [['Approve','a','approve'],['Decline','d','decline']].forEach(function(x){var n=document.createElement('button');n.className=x[1];n.textContent=x[0];n.onclick=function(){decide(it,x[2],c)};c.appendChild(n)});l.appendChild(c)});
 document.getElementById('sub').textContent=Object.keys(items).length?'Waiting for your decision.':'Nothing waiting. Your agents ask here before anything leaves your account.'}
async function decide(it,verdict,card){var bs=card.querySelectorAll('button');bs.forEach(function(b){b.disabled=true});try{
 var ch=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(it.id+'|'+verdict+'|'+it.nonce)));
 var a=await navigator.credentials.get({publicKey:{challenge:ch,rpId:location.hostname,allowCredentials:[{type:'public-key',id:ub(cred().id)}],userVerification:'required',timeout:60000}});
 await put({type:'decision',id:it.id,verdict:verdict,nonce:it.nonce,authData:b64(a.response.authenticatorData),clientData:b64(a.response.clientDataJSON),sig:b64(a.response.signature)});
 delete items[it.id];render();st(verdict==='approve'?'Approved.':'Declined.')}catch(e){bs.forEach(function(b){b.disabled=false});st('Not sent: '+e.message)}}
async function setup(){try{var c=await navigator.credentials.create({publicKey:{rp:{name:'MIM',id:location.hostname},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:'aim-approver',displayName:'MIM approver'},challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'preferred',userVerification:'required'},timeout:60000}});
 var o={id:b64(c.rawId),pub:b64(c.response.getPublicKey())};await put({type:'enroll',cred_id:o.id,pub:o.pub});localStorage.setItem('aimcred',JSON.stringify(o));document.getElementById('setup').hidden=true;st('Passkey created. Waiting for your Mac to confirm.')}catch(e){st('Setup failed: '+e.message)}}
async function poll(){try{var r=await api('/v2/chan/get?chan='+encodeURIComponent(S.c)+'&after='+seq);for(var i=0;i<r.msgs.length;i++){var m=r.msgs[i];seq=m.seq;try{var o=await dec(m.blob);if(o.type==='item')items[o.id]=o;else if(o.type==='cleared')delete items[o.id];else if(o.type==='enrolled')st('Phone confirmed. You can approve from here.')}catch(e){}}render()}catch(e){st('Offline: '+e.message)}}
if(!S){document.getElementById('sub').textContent='Open the setup link from your Mac to connect this phone.'}else{document.getElementById('go').onclick=setup;if(!cred())document.getElementById('setup').hidden=false;poll();setInterval(poll,3000)}
</script></body></html>`;
