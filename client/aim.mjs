// AIM client core: identity + device keys, certificates, sealed+signed envelopes. The relay is never trusted for keys.
import _s from 'libsodium-wrappers';import {createHash} from 'node:crypto';const sha256hex=b=>createHash('sha256').update(b).digest('hex');
export const ready=_s.ready; const s=()=>_s;
const b64=u=>s().to_base64(u,s().base64_variants.ORIGINAL), ub=t=>s().from_base64(t,s().base64_variants.ORIGINAL);
export const canonical=v=>JSON.stringify(v,Object.keys(flat(v)).sort());
function flat(v,o={}){if(v&&typeof v==='object')for(const k in v){o[k]=1;flat(v[k],o);}return o;}
export function newIdentity(){const k=s().crypto_sign_keypair();return {pub:b64(k.publicKey),priv:b64(k.privateKey)};}
export function newDevice(){const g=s().crypto_sign_keypair(),x=s().crypto_box_keypair();return {sign_pub:b64(g.publicKey),sign_priv:b64(g.privateKey),box_pub:b64(x.publicKey),box_priv:b64(x.privateKey)};}
export function sign(priv,payload){return {payload,sig:b64(s().crypto_sign_detached(canonical(payload),ub(priv)))};}
export function verify(pub,signed){try{return s().crypto_sign_verify_detached(ub(signed.sig),canonical(signed.payload),ub(pub));}catch{return false;}}
export function certify(identity,{handle,home_id,sign_key,box_key,agents},ttl=86400,now=Math.floor(Date.now()/1000)){
  return sign(identity.priv,{v:2,kind:'aim-home-cert',handle,home_id,sign_key,box_key,agents:[...agents].sort(),not_before:now-60,expires_at:now+ttl});}
export function checkCert(identityPub,handle,cert,now=Math.floor(Date.now()/1000)){
  const p=cert?.payload;return !!p&&p.kind==='aim-home-cert'&&p.handle===handle&&p.not_before<=now&&p.expires_at>now&&verify(identityPub,cert);}
// Pinned identities (TOFU): the first verified identity for a handle is pinned; a later change is refused.
export class Pins{constructor(store={}){this.store=store;}
  check(handle,identityPub){const was=this.store[handle];if(!was){this.store[handle]=identityPub;return 'pinned';}return was===identityPub?'match':'changed';}
  safety(a,b){return s().crypto_generichash(10,[a,b].sort().join('|'),null,'hex').match(/.{4}/g).join(' ');}}
// Seal for one recipient home: sign inner then seal to its box key. Relay sees only ciphertext.
export function seal(device,from,to,box_pub,body){
  const inner=sign(device.sign_priv,{v:2,from,to,body,sent_at:Math.floor(Date.now()/1000),nonce:b64(s().randombytes_buf(12))});
  return {v:2,alg:'x25519-xsalsa20poly1305-sealed+ed25519',ct:b64(s().crypto_box_seal(canonical(inner),ub(box_pub)))};}
export function open(device,envelope,senderCertSignKey){
  const inner=JSON.parse(s().to_string(s().crypto_box_seal_open(ub(envelope.ct),ub(device.box_pub),ub(device.box_priv))));
  if(!verify(senderCertSignKey,inner))throw new Error('Bad sender signature');return inner.payload;}
// Resolve a recipient: fetch identity+certs from relay, verify against the pinned identity, return usable homes for an agent.
export async function resolve(fetchJson,pins,handle,agent){
  const id=await fetchJson('/v2/identity/'+handle);const pin=pins.check(handle,id.identity_key);if(pin==='changed')throw new Error('Identity key changed for @'+handle+'; re-confirm before sending');
  const valid=id.homes.filter(h=>checkCert(id.identity_key,handle,h.cert));
  const homes=valid.filter(h=>agent==='*'||h.cert.payload.agents.includes(agent));
  if(!homes.length)throw new Error('No verified home hosts @'+handle+'/'+agent);return {identity:id.identity_key,homes,allHomes:valid};}
// Artifacts: one-time key per file; relay stores only ciphertext. Key, nonce and hash ride inside the sealed message.
export function lockFile(bytes){const key=s().crypto_secretbox_keygen(),nonce=s().randombytes_buf(s().crypto_secretbox_NONCEBYTES);
  return {cipher:s().crypto_secretbox_easy(bytes,nonce,key),key:b64(key),nonce:b64(nonce),sha256:sha256hex(bytes),size:bytes.length};}
export function unlockFile(cipher,{key,nonce,sha256}){const out=s().crypto_secretbox_open_easy(new Uint8Array(cipher),ub(nonce),ub(key));if(sha256hex(out)!==sha256)throw new Error('file hash mismatch');return out;}
