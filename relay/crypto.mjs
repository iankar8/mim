// Pure-JS AIM v2 crypto for Cloudflare Workers (zero WASM, zero node:* imports).
// Wire-compatible with client/aim.mjs (libsodium Ed25519 + X25519-XSalsa20-Poly1305 sealed boxes).
import nacl from 'tweetnacl';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(u) {
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
}

export function fromB64(t) {
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function flat(v, o = {}) {
  if (v && typeof v === 'object') for (const k in v) { o[k] = 1; flat(v[k], o); }
  return o;
}

export const canonical = (v) => JSON.stringify(v, Object.keys(flat(v)).sort());

// --- RFC 7693 BLAKE2b (BigInt, unkeyed) for libsodium crypto_box_seal nonce ---
const M64 = 0xffffffffffffffffn;
const IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SIGMA = [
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

export function blake2b(input, outlen = 24) {
  const h = IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(outlen);
  const len = input.length;
  const blocks = Math.max(1, Math.ceil(len / 128));
  let t = 0n;

  for (let b = 0; b < blocks; b++) {
    const start = b * 128;
    const end = Math.min(start + 128, len);
    const last = b === blocks - 1;
    t += BigInt(end - start);

    const buf = new Uint8Array(128);
    buf.set(input.subarray(start, end), 0);
    const dv = new DataView(buf.buffer);
    const m = new Array(16);
    for (let i = 0; i < 16; i++) m[i] = dv.getBigUint64(i * 8, true);

    const v = new Array(16);
    for (let i = 0; i < 8; i++) { v[i] = h[i]; v[i + 8] = IV[i]; }
    v[12] ^= t & M64;
    v[13] ^= (t >> 64n) & M64;
    if (last) v[14] ^= M64;

    const G = (a, b2, c, d, x, y) => {
      v[a] = (v[a] + v[b2] + x) & M64;
      v[d] = rotr64(v[d] ^ v[a], 32n);
      v[c] = (v[c] + v[d]) & M64;
      v[b2] = rotr64(v[b2] ^ v[c], 24n);
      v[a] = (v[a] + v[b2] + y) & M64;
      v[d] = rotr64(v[d] ^ v[a], 16n);
      v[c] = (v[c] + v[d]) & M64;
      v[b2] = rotr64(v[b2] ^ v[c], 63n);
    };

    for (let r = 0; r < 12; r++) {
      const s = SIGMA[r % 10];
      G(0, 4, 8, 12, m[s[0]], m[s[1]]);
      G(1, 5, 9, 13, m[s[2]], m[s[3]]);
      G(2, 6, 10, 14, m[s[4]], m[s[5]]);
      G(3, 7, 11, 15, m[s[6]], m[s[7]]);
      G(0, 5, 10, 15, m[s[8]], m[s[9]]);
      G(1, 6, 11, 12, m[s[10]], m[s[11]]);
      G(2, 7, 8, 13, m[s[12]], m[s[13]]);
      G(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }

  const out = new Uint8Array(64);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) dv.setBigUint64(i * 8, h[i], true);
  return out.slice(0, outlen);
}

function sealNonce(epk, rpk) {
  const combined = new Uint8Array(epk.length + rpk.length);
  combined.set(epk, 0);
  combined.set(rpk, epk.length);
  return blake2b(combined, 24);
}

export function sealedBoxEncrypt(msgBytes, recipientBoxPub) {
  const eph = nacl.box.keyPair();
  const nonce = sealNonce(eph.publicKey, recipientBoxPub);
  const ct = nacl.box(msgBytes, nonce, recipientBoxPub, eph.secretKey);
  const out = new Uint8Array(eph.publicKey.length + ct.length);
  out.set(eph.publicKey, 0);
  out.set(ct, eph.publicKey.length);
  return out;
}

export function sealedBoxDecrypt(sealedBytes, recipientBoxPub, recipientBoxPriv) {
  if (sealedBytes.length < 48) throw new Error('Ciphertext too short');
  const epk = sealedBytes.subarray(0, 32);
  const ct = sealedBytes.subarray(32);
  const nonce = sealNonce(epk, recipientBoxPub);
  const plain = nacl.box.open(ct, nonce, epk, recipientBoxPriv);
  if (!plain) throw new Error('Failed to open sealed envelope');
  return plain;
}

// --- AIM v2 high-level primitives (exact parity with client/aim.mjs) ---------
export function newIdentity() {
  const k = nacl.sign.keyPair();
  return { pub: toB64(k.publicKey), priv: toB64(k.secretKey) };
}

export function newDevice() {
  const g = nacl.sign.keyPair();
  const x = nacl.box.keyPair();
  return {
    sign_pub: toB64(g.publicKey),
    sign_priv: toB64(g.secretKey),
    box_pub: toB64(x.publicKey),
    box_priv: toB64(x.secretKey),
  };
}

export function sign(privB64, payload) {
  const sig = nacl.sign.detached(enc.encode(canonical(payload)), fromB64(privB64));
  return { payload, sig: toB64(sig) };
}

export function verify(pubB64, signed) {
  try {
    return nacl.sign.detached.verify(enc.encode(canonical(signed.payload)), fromB64(signed.sig), fromB64(pubB64));
  } catch {
    return false;
  }
}

export function certify(identity, { handle, home_id, sign_key, box_key, agents }, ttl = 86400, now = Math.floor(Date.now() / 1000)) {
  return sign(identity.priv, {
    v: 2,
    kind: 'aim-home-cert',
    handle,
    home_id,
    sign_key,
    box_key,
    agents: [...agents].sort(),
    not_before: now - 60,
    expires_at: now + ttl,
  });
}

export function checkCert(identityPub, handle, cert, now = Math.floor(Date.now() / 1000)) {
  const p = cert?.payload;
  return !!p && p.kind === 'aim-home-cert' && p.handle === handle && p.not_before <= now && p.expires_at > now && verify(identityPub, cert);
}

export function seal(device, from, to, boxPubB64, body) {
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const inner = sign(device.sign_priv, {
    v: 2,
    from,
    to,
    body,
    sent_at: Math.floor(Date.now() / 1000),
    nonce: toB64(nonceBytes),
  });
  const sealed = sealedBoxEncrypt(enc.encode(canonical(inner)), fromB64(boxPubB64));
  return { v: 2, alg: 'x25519-xsalsa20poly1305-sealed+ed25519', ct: toB64(sealed) };
}

export function open(device, envelope, senderCertSignKey) {
  const plain = sealedBoxDecrypt(fromB64(envelope.ct), fromB64(device.box_pub), fromB64(device.box_priv));
  const inner = JSON.parse(dec.decode(plain));
  if (!verify(senderCertSignKey, inner)) throw new Error('Bad sender signature');
  return inner.payload;
}

export function secretboxLock(bytes) {
  const key = new Uint8Array(nacl.secretbox.keyLength);
  const nonce = new Uint8Array(nacl.secretbox.nonceLength);
  crypto.getRandomValues(key);
  crypto.getRandomValues(nonce);
  const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { cipher: nacl.secretbox(u8, nonce, key), key: toB64(key), nonce: toB64(nonce) };
}

export function secretboxOpen(cipher, keyB64, nonceB64) {
  const u8 = new Uint8Array(cipher.buffer, cipher.byteOffset, cipher.byteLength);
  const out = nacl.secretbox.open(u8, fromB64(nonceB64), fromB64(keyB64));
  if (!out) throw new Error('wrong secret key for the given ciphertext');
  return out;
}
