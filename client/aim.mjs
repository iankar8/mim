// AIM client core (Node 22+): native OpenSSL Ed25519 + X25519, HSalsa20/XSalsa20-Poly1305 + BLAKE2b.
// Bit-for-bit wire-compatible with libsodium and relay/crypto.mjs. The relay is never trusted for keys.
import {
  createHash, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, randomBytes, sign as edSign, timingSafeEqual, verify as edVerify,
} from 'node:crypto';

const enc = new TextEncoder();
const dec = new TextDecoder();
const toB64 = (u) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('base64');
const fromB64 = (t) => new Uint8Array(Buffer.from(t, 'base64'));
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const toHex = (u) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('hex');

const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const ED_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const ZERO16 = new Uint8Array(16);

// --- RFC 7693 BLAKE2b (unkeyed, BigInt) for libsodium sealed-box nonce & safety numbers ---
const M64 = 0xffffffffffffffffn;
const B2_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const rotr64 = (x, n) => ((x >> n) | ((x << (64n - n)) & M64)) & M64;

function blake2b(input, outlen = 24) {
  const h = B2_IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(outlen);
  const len = input.length;
  const blocks = Math.max(1, Math.ceil(len / 128));
  let t = 0n;
  for (let b = 0; b < blocks; b++) {
    const start = b * 128, end = Math.min(start + 128, len);
    t += BigInt(end - start);
    const buf = new Uint8Array(128);
    buf.set(input.subarray(start, end), 0);
    const dv = new DataView(buf.buffer);
    const m = new Array(16);
    for (let i = 0; i < 16; i++) m[i] = dv.getBigUint64(i * 8, true);
    const v = [...h, ...B2_IV];
    v[12] ^= t & M64;
    v[13] ^= (t >> 64n) & M64;
    if (b === blocks - 1) v[14] ^= M64;
    const G = (a, b2, c, d, x, y) => {
      v[a] = (v[a] + v[b2] + x) & M64; v[d] = rotr64(v[d] ^ v[a], 32n);
      v[c] = (v[c] + v[d]) & M64; v[b2] = rotr64(v[b2] ^ v[c], 24n);
      v[a] = (v[a] + v[b2] + y) & M64; v[d] = rotr64(v[d] ^ v[a], 16n);
      v[c] = (v[c] + v[d]) & M64; v[b2] = rotr64(v[b2] ^ v[c], 63n);
    };
    for (let r = 0; r < 12; r++) {
      const s = B2_SIGMA[r % 10];
      G(0, 4, 8, 12, m[s[0]], m[s[1]]); G(1, 5, 9, 13, m[s[2]], m[s[3]]);
      G(2, 6, 10, 14, m[s[4]], m[s[5]]); G(3, 7, 11, 15, m[s[6]], m[s[7]]);
      G(0, 5, 10, 15, m[s[8]], m[s[9]]); G(1, 6, 11, 12, m[s[10]], m[s[11]]);
      G(2, 7, 8, 13, m[s[12]], m[s[13]]); G(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }
  const out = new Uint8Array(64);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) dv.setBigUint64(i * 8, h[i], true);
  return out.subarray(0, outlen);
}

// --- NaCl HSalsa20 / Salsa20 / XSalsa20-Poly1305 (RFC 7539 / libsodium wire parity) ---
const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const w32le = (b, o, v) => { b[o] = v; b[o + 1] = v >>> 8; b[o + 2] = v >>> 16; b[o + 3] = v >>> 24; };
const rotl32 = (v, n) => ((v << n) | (v >>> (32 - n))) >>> 0;

function salsaCore(out, inp, key, hsalsa) {
  const x = new Uint32Array(16);
  const s = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
  x[0] = s[0]; x[5] = s[1]; x[10] = s[2]; x[15] = s[3];
  for (let i = 0; i < 4; i++) {
    x[1 + i] = u32le(key, i * 4);
    x[11 + i] = u32le(key, 16 + i * 4);
    x[6 + i] = u32le(inp, i * 4);
  }
  const j = x.slice();
  const qr = (a, b, c, d) => {
    x[b] ^= rotl32((x[a] + x[d]) >>> 0, 7);
    x[c] ^= rotl32((x[b] + x[a]) >>> 0, 9);
    x[d] ^= rotl32((x[c] + x[b]) >>> 0, 13);
    x[a] ^= rotl32((x[d] + x[c]) >>> 0, 18);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12); qr(5, 9, 13, 1); qr(10, 14, 2, 6); qr(15, 3, 7, 11);
    qr(0, 1, 2, 3); qr(5, 6, 7, 4); qr(10, 11, 8, 9); qr(15, 12, 13, 14);
  }
  if (hsalsa) {
    [0, 5, 10, 15, 6, 7, 8, 9].forEach((idx, i) => w32le(out, i * 4, x[idx]));
  } else {
    for (let i = 0; i < 16; i++) w32le(out, i * 4, (x[i] + j[i]) >>> 0);
  }
}

function hsalsa20(key, nonce16) {
  const out = new Uint8Array(32);
  salsaCore(out, nonce16, key, true);
  return out;
}

const P1305 = (1n << 130n) - 5n;
const leBigInt = (u) => { let v = 0n; for (let i = u.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(u[i]); return v; };

function poly1305(msg, key32) {
  const r = leBigInt(key32.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const s = leBigInt(key32.subarray(16, 32));
  let acc = 0n;
  for (let i = 0; i < msg.length; i += 16) {
    const chunk = msg.subarray(i, Math.min(i + 16, msg.length));
    const n = leBigInt(chunk) | (1n << BigInt(chunk.length * 8));
    acc = ((acc + n) * r) % P1305;
  }
  let tag = (acc + s) & ((1n << 128n) - 1n);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) { out[i] = Number(tag & 0xffn); tag >>= 8n; }
  return out;
}

function xsalsa20Xor(subkey, nonce8, input) {
  const out = new Uint8Array(input.length);
  const polyKey = new Uint8Array(32);
  const blk = new Uint8Array(64);
  const inp = new Uint8Array(16);
  inp.set(nonce8, 0);
  let off = 0, ctr = 0;
  // Block 0: bytes 0..31 are Poly1305 key, bytes 32..63 XOR first 32 message bytes
  salsaCore(blk, inp, subkey, false);
  polyKey.set(blk.subarray(0, 32), 0);
  const first = Math.min(32, input.length);
  for (let i = 0; i < first; i++) out[i] = input[i] ^ blk[32 + i];
  off = first;
  while (off < input.length) {
    ctr++;
    w32le(inp, 8, ctr >>> 0);
    w32le(inp, 12, Math.floor(ctr / 0x100000000) >>> 0);
    salsaCore(blk, inp, subkey, false);
    const n = Math.min(64, input.length - off);
    for (let i = 0; i < n; i++) out[off + i] = input[off + i] ^ blk[i];
    off += n;
  }
  return { out, polyKey };
}

function secretboxEncrypt(msg, nonce, key) {
  const sub = hsalsa20(key, nonce.subarray(0, 16));
  const { out: ct, polyKey } = xsalsa20Xor(sub, nonce.subarray(16, 24), msg);
  const tag = poly1305(ct, polyKey);
  const res = new Uint8Array(16 + ct.length);
  res.set(tag, 0);
  res.set(ct, 16);
  return res;
}

function secretboxDecrypt(boxed, nonce, key) {
  if (boxed.length < 16) return null;
  const sub = hsalsa20(key, nonce.subarray(0, 16));
  const tag = boxed.subarray(0, 16);
  const ct = boxed.subarray(16);
  const blk0 = new Uint8Array(64);
  const inp = new Uint8Array(16);
  inp.set(nonce.subarray(16, 24), 0);
  salsaCore(blk0, inp, sub, false);
  const expected = poly1305(ct, blk0.subarray(0, 32));
  if (!timingSafeEqual(tag, expected)) return null;
  return xsalsa20Xor(sub, nonce.subarray(16, 24), ct).out;
}

// --- Native OpenSSL Ed25519 + X25519 helpers ---
function genEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const seed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const priv = Buffer.concat([seed, pub]); // 64-byte libsodium/NaCl format
  return { pub: toB64(pub), priv: toB64(priv) };
}

function genX25519() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pub = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32));
  const priv = new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32));
  return { pub, priv };
}

function boxSharedKey(theirPub32, myPriv32) {
  const shared = diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.concat([X_PKCS8, myPriv32]), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: Buffer.concat([X_SPKI, theirPub32]), format: 'der', type: 'spki' }),
  });
  return hsalsa20(shared, ZERO16);
}

function sealNonce(epk, rpk) {
  const combined = new Uint8Array(64);
  combined.set(epk, 0);
  combined.set(rpk, 32);
  return blake2b(combined, 24);
}

// --- AIM v2 public API ---
function flat(v, o = {}) {
  if (v && typeof v === 'object') for (const k in v) { o[k] = 1; flat(v[k], o); }
  return o;
}

export const ready = Promise.resolve();
export const canonical = (v) => JSON.stringify(v, Object.keys(flat(v)).sort());

export function newIdentity() { return genEd25519(); }

export function newDevice() {
  const g = genEd25519();
  const x = genX25519();
  return { sign_pub: g.pub, sign_priv: g.priv, box_pub: toB64(x.pub), box_priv: toB64(x.priv) };
}

export function sign(privB64, payload) {
  const seed = fromB64(privB64).subarray(0, 32);
  const key = createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed]), format: 'der', type: 'pkcs8' });
  const sig = edSign(null, Buffer.from(canonical(payload)), key);
  return { payload, sig: toB64(sig) };
}

export function verify(pubB64, signed) {
  try {
    const key = createPublicKey({ key: Buffer.concat([ED_SPKI, fromB64(pubB64)]), format: 'der', type: 'spki' });
    return edVerify(null, Buffer.from(canonical(signed.payload)), key, fromB64(signed.sig));
  } catch {
    return false;
  }
}

export function certify(identity, { handle, home_id, sign_key, box_key, agents }, ttl = 86400, now = Math.floor(Date.now() / 1000)) {
  return sign(identity.priv, {
    v: 2, kind: 'aim-home-cert', handle, home_id, sign_key, box_key,
    agents: [...agents].sort(), not_before: now - 60, expires_at: now + ttl,
  });
}

export function checkCert(identityPub, handle, cert, now = Math.floor(Date.now() / 1000)) {
  const p = cert?.payload;
  return !!p && p.kind === 'aim-home-cert' && p.handle === handle && p.not_before <= now && p.expires_at > now && verify(identityPub, cert);
}

export function seal(device, from, to, boxPubB64, body) {
  const inner = sign(device.sign_priv, {
    v: 2, from, to, body, sent_at: Math.floor(Date.now() / 1000), nonce: toB64(randomBytes(12)),
  });
  const rpk = fromB64(boxPubB64);
  const eph = genX25519();
  const ct = secretboxEncrypt(enc.encode(canonical(inner)), sealNonce(eph.pub, rpk), boxSharedKey(rpk, eph.priv));
  const out = new Uint8Array(32 + ct.length);
  out.set(eph.pub, 0);
  out.set(ct, 32);
  return { v: 2, alg: 'x25519-xsalsa20poly1305-sealed+ed25519', ct: toB64(out) };
}

export function open(device, envelope, senderCertSignKey) {
  const raw = fromB64(envelope.ct);
  if (raw.length < 48) throw new Error('Ciphertext too short');
  const epk = raw.subarray(0, 32), ct = raw.subarray(32);
  const rpk = fromB64(device.box_pub), rsk = fromB64(device.box_priv);
  const plain = secretboxDecrypt(ct, sealNonce(epk, rpk), boxSharedKey(epk, rsk));
  if (!plain) throw new Error('Failed to open sealed envelope');
  const inner = JSON.parse(dec.decode(plain));
  if (!verify(senderCertSignKey, inner)) throw new Error('Bad sender signature');
  return inner.payload;
}

// Pinned identities (TOFU): the first verified identity for a handle is pinned; a later change is refused.
export class Pins {
  constructor(store = {}) { this.store = store; }
  check(handle, identityPub) {
    const was = this.store[handle];
    if (!was) { this.store[handle] = identityPub; return 'pinned'; }
    return was === identityPub ? 'match' : 'changed';
  }
  safety(a, b) {
    return toHex(blake2b(enc.encode([a, b].sort().join('|')), 10)).match(/.{4}/g).join(' ');
  }
}

// Resolve a recipient: fetch identity+certs from relay, verify against the pinned identity, return usable homes for an agent.
export async function resolve(fetchJson, pins, handle, agent) {
  const id = await fetchJson('/v2/identity/' + handle);
  const pin = pins.check(handle, id.identity_key);
  if (pin === 'changed') throw new Error('Identity key changed for @' + handle + '; re-confirm before sending');
  const valid = id.homes.filter((h) => checkCert(id.identity_key, handle, h.cert));
  const homes = valid.filter((h) => agent === '*' || h.cert.payload.agents.includes(agent));
  if (!homes.length) throw new Error('No verified home hosts @' + handle + '/' + agent);
  return { identity: id.identity_key, homes, allHomes: valid };
}

// Artifacts: one-time key per file; relay stores only ciphertext. Key, nonce and hash ride inside the sealed message.
export function lockFile(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const key = randomBytes(32), nonce = randomBytes(24);
  return { cipher: secretboxEncrypt(u8, nonce, key), key: toB64(key), nonce: toB64(nonce), sha256: sha256hex(u8), size: u8.length };
}

export function unlockFile(cipher, { key, nonce, sha256 }) {
  const u8 = cipher instanceof Uint8Array ? cipher : new Uint8Array(cipher);
  const out = secretboxDecrypt(u8, fromB64(nonce), fromB64(key));
  if (!out) throw new Error('wrong secret key for the given ciphertext');
  if (sha256hex(out) !== sha256) throw new Error('file hash mismatch');
  return out;
}
