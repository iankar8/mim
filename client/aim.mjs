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

// Salsa20/20 core on int32 locals (same column/row quarter-rounds as the reference). `o` receives x (hsalsa) or x + j (salsa).
// Signed int32 arithmetic has the same bit patterns as uint32 arithmetic mod 2^32.
function salsa20Words(o, j, add) {
  const j0 = j[0], j1 = j[1], j2 = j[2], j3 = j[3], j4 = j[4], j5 = j[5], j6 = j[6], j7 = j[7];
  const j8 = j[8], j9 = j[9], j10 = j[10], j11 = j[11], j12 = j[12], j13 = j[13], j14 = j[14], j15 = j[15];
  let x0 = j0, x1 = j1, x2 = j2, x3 = j3, x4 = j4, x5 = j5, x6 = j6, x7 = j7;
  let x8 = j8, x9 = j9, x10 = j10, x11 = j11, x12 = j12, x13 = j13, x14 = j14, x15 = j15, u;
  for (let i = 0; i < 10; i++) {
    // column round: qr(0,4,8,12) qr(5,9,13,1) qr(10,14,2,6) qr(15,3,7,11)
    u = (x0 + x12) | 0; x4 ^= (u << 7) | (u >>> 25);
    u = (x4 + x0) | 0; x8 ^= (u << 9) | (u >>> 23);
    u = (x8 + x4) | 0; x12 ^= (u << 13) | (u >>> 19);
    u = (x12 + x8) | 0; x0 ^= (u << 18) | (u >>> 14);
    u = (x5 + x1) | 0; x9 ^= (u << 7) | (u >>> 25);
    u = (x9 + x5) | 0; x13 ^= (u << 9) | (u >>> 23);
    u = (x13 + x9) | 0; x1 ^= (u << 13) | (u >>> 19);
    u = (x1 + x13) | 0; x5 ^= (u << 18) | (u >>> 14);
    u = (x10 + x6) | 0; x14 ^= (u << 7) | (u >>> 25);
    u = (x14 + x10) | 0; x2 ^= (u << 9) | (u >>> 23);
    u = (x2 + x14) | 0; x6 ^= (u << 13) | (u >>> 19);
    u = (x6 + x2) | 0; x10 ^= (u << 18) | (u >>> 14);
    u = (x15 + x11) | 0; x3 ^= (u << 7) | (u >>> 25);
    u = (x3 + x15) | 0; x7 ^= (u << 9) | (u >>> 23);
    u = (x7 + x3) | 0; x11 ^= (u << 13) | (u >>> 19);
    u = (x11 + x7) | 0; x15 ^= (u << 18) | (u >>> 14);
    // row round: qr(0,1,2,3) qr(5,6,7,4) qr(10,11,8,9) qr(15,12,13,14)
    u = (x0 + x3) | 0; x1 ^= (u << 7) | (u >>> 25);
    u = (x1 + x0) | 0; x2 ^= (u << 9) | (u >>> 23);
    u = (x2 + x1) | 0; x3 ^= (u << 13) | (u >>> 19);
    u = (x3 + x2) | 0; x0 ^= (u << 18) | (u >>> 14);
    u = (x5 + x4) | 0; x6 ^= (u << 7) | (u >>> 25);
    u = (x6 + x5) | 0; x7 ^= (u << 9) | (u >>> 23);
    u = (x7 + x6) | 0; x4 ^= (u << 13) | (u >>> 19);
    u = (x4 + x7) | 0; x5 ^= (u << 18) | (u >>> 14);
    u = (x10 + x9) | 0; x11 ^= (u << 7) | (u >>> 25);
    u = (x11 + x10) | 0; x8 ^= (u << 9) | (u >>> 23);
    u = (x8 + x11) | 0; x9 ^= (u << 13) | (u >>> 19);
    u = (x9 + x8) | 0; x10 ^= (u << 18) | (u >>> 14);
    u = (x15 + x14) | 0; x12 ^= (u << 7) | (u >>> 25);
    u = (x12 + x15) | 0; x13 ^= (u << 9) | (u >>> 23);
    u = (x13 + x12) | 0; x14 ^= (u << 13) | (u >>> 19);
    u = (x14 + x13) | 0; x15 ^= (u << 18) | (u >>> 14);
  }
  if (add) {
    x0 = (x0 + j0) | 0; x1 = (x1 + j1) | 0; x2 = (x2 + j2) | 0; x3 = (x3 + j3) | 0;
    x4 = (x4 + j4) | 0; x5 = (x5 + j5) | 0; x6 = (x6 + j6) | 0; x7 = (x7 + j7) | 0;
    x8 = (x8 + j8) | 0; x9 = (x9 + j9) | 0; x10 = (x10 + j10) | 0; x11 = (x11 + j11) | 0;
    x12 = (x12 + j12) | 0; x13 = (x13 + j13) | 0; x14 = (x14 + j14) | 0; x15 = (x15 + j15) | 0;
  }
  o[0] = x0; o[1] = x1; o[2] = x2; o[3] = x3; o[4] = x4; o[5] = x5; o[6] = x6; o[7] = x7;
  o[8] = x8; o[9] = x9; o[10] = x10; o[11] = x11; o[12] = x12; o[13] = x13; o[14] = x14; o[15] = x15;
}

// Salsa20 input block: constants, 32-byte key, 16-byte input (nonce||counter for Salsa20, nonce16 for HSalsa20).
function salsaState(key, inp) {
  const j = new Int32Array(16);
  j[0] = 0x61707865; j[5] = 0x3320646e; j[10] = 0x79622d32; j[15] = 0x6b206574;
  for (let i = 0; i < 4; i++) {
    j[1 + i] = u32le(key, i * 4);
    j[11 + i] = u32le(key, 16 + i * 4);
    j[6 + i] = u32le(inp, i * 4);
  }
  return j;
}

function salsaCore(out, inp, key, hsalsa) {
  const o = new Int32Array(16);
  salsa20Words(o, salsaState(key, inp), !hsalsa);
  if (hsalsa) {
    const idx = [0, 5, 10, 15, 6, 7, 8, 9];
    for (let i = 0; i < 8; i++) w32le(out, i * 4, o[idx[i]]);
  } else {
    for (let i = 0; i < 16; i++) w32le(out, i * 4, o[i]);
  }
}

function hsalsa20(key, nonce16) {
  const out = new Uint8Array(32);
  salsaCore(out, nonce16, key, true);
  return out;
}

// Poly1305 (RFC 8439) with 10 limbs of 13 bits (poly1305-donna-16 layout, as in tweetnacl-js), exact in JS numbers.
// Bounds per block: h[i] < 2^14.1 and 5*r[i] < 2^15.4, so every 5-term partial sum stays < 2^32 for the `>>> 13` carries.
const le16 = (b, o) => b[o] | (b[o + 1] << 8);

function poly1305Blocks(h, r, m, pos, end, hibit) {
  const r0 = r[0], r1 = r[1], r2 = r[2], r3 = r[3], r4 = r[4], r5 = r[5], r6 = r[6], r7 = r[7], r8 = r[8], r9 = r[9];
  const s1 = 5 * r1, s2 = 5 * r2, s3 = 5 * r3, s4 = 5 * r4, s5 = 5 * r5, s6 = 5 * r6, s7 = 5 * r7, s8 = 5 * r8, s9 = 5 * r9;
  let h0 = h[0], h1 = h[1], h2 = h[2], h3 = h[3], h4 = h[4], h5 = h[5], h6 = h[6], h7 = h[7], h8 = h[8], h9 = h[9];
  let t0, t1, t2, t3, t4, t5, t6, t7, c, d0, d1, d2, d3, d4, d5, d6, d7, d8, d9;
  for (; pos + 16 <= end; pos += 16) {
    t0 = le16(m, pos); t1 = le16(m, pos + 2); t2 = le16(m, pos + 4); t3 = le16(m, pos + 6);
    t4 = le16(m, pos + 8); t5 = le16(m, pos + 10); t6 = le16(m, pos + 12); t7 = le16(m, pos + 14);
    h0 += t0 & 0x1fff;
    h1 += ((t0 >>> 13) | (t1 << 3)) & 0x1fff;
    h2 += ((t1 >>> 10) | (t2 << 6)) & 0x1fff;
    h3 += ((t2 >>> 7) | (t3 << 9)) & 0x1fff;
    h4 += ((t3 >>> 4) | (t4 << 12)) & 0x1fff;
    h5 += (t4 >>> 1) & 0x1fff;
    h6 += ((t4 >>> 14) | (t5 << 2)) & 0x1fff;
    h7 += ((t5 >>> 11) | (t6 << 5)) & 0x1fff;
    h8 += ((t6 >>> 8) | (t7 << 8)) & 0x1fff;
    h9 += (t7 >>> 5) | hibit;
    // d = h * r mod 2^130 - 5 (limb i+j >= 10 wraps with factor 5), carried 13 bits at a time.
    d0 = h0 * r0 + h1 * s9 + h2 * s8 + h3 * s7 + h4 * s6;
    c = d0 >>> 13; d0 &= 0x1fff;
    d0 += h5 * s5 + h6 * s4 + h7 * s3 + h8 * s2 + h9 * s1;
    c += d0 >>> 13; d0 &= 0x1fff;
    d1 = c + h0 * r1 + h1 * r0 + h2 * s9 + h3 * s8 + h4 * s7;
    c = d1 >>> 13; d1 &= 0x1fff;
    d1 += h5 * s6 + h6 * s5 + h7 * s4 + h8 * s3 + h9 * s2;
    c += d1 >>> 13; d1 &= 0x1fff;
    d2 = c + h0 * r2 + h1 * r1 + h2 * r0 + h3 * s9 + h4 * s8;
    c = d2 >>> 13; d2 &= 0x1fff;
    d2 += h5 * s7 + h6 * s6 + h7 * s5 + h8 * s4 + h9 * s3;
    c += d2 >>> 13; d2 &= 0x1fff;
    d3 = c + h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s9;
    c = d3 >>> 13; d3 &= 0x1fff;
    d3 += h5 * s8 + h6 * s7 + h7 * s6 + h8 * s5 + h9 * s4;
    c += d3 >>> 13; d3 &= 0x1fff;
    d4 = c + h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0;
    c = d4 >>> 13; d4 &= 0x1fff;
    d4 += h5 * s9 + h6 * s8 + h7 * s7 + h8 * s6 + h9 * s5;
    c += d4 >>> 13; d4 &= 0x1fff;
    d5 = c + h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1;
    c = d5 >>> 13; d5 &= 0x1fff;
    d5 += h5 * r0 + h6 * s9 + h7 * s8 + h8 * s7 + h9 * s6;
    c += d5 >>> 13; d5 &= 0x1fff;
    d6 = c + h0 * r6 + h1 * r5 + h2 * r4 + h3 * r3 + h4 * r2;
    c = d6 >>> 13; d6 &= 0x1fff;
    d6 += h5 * r1 + h6 * r0 + h7 * s9 + h8 * s8 + h9 * s7;
    c += d6 >>> 13; d6 &= 0x1fff;
    d7 = c + h0 * r7 + h1 * r6 + h2 * r5 + h3 * r4 + h4 * r3;
    c = d7 >>> 13; d7 &= 0x1fff;
    d7 += h5 * r2 + h6 * r1 + h7 * r0 + h8 * s9 + h9 * s8;
    c += d7 >>> 13; d7 &= 0x1fff;
    d8 = c + h0 * r8 + h1 * r7 + h2 * r6 + h3 * r5 + h4 * r4;
    c = d8 >>> 13; d8 &= 0x1fff;
    d8 += h5 * r3 + h6 * r2 + h7 * r1 + h8 * r0 + h9 * s9;
    c += d8 >>> 13; d8 &= 0x1fff;
    d9 = c + h0 * r9 + h1 * r8 + h2 * r7 + h3 * r6 + h4 * r5;
    c = d9 >>> 13; d9 &= 0x1fff;
    d9 += h5 * r4 + h6 * r3 + h7 * r2 + h8 * r1 + h9 * r0;
    c += d9 >>> 13; d9 &= 0x1fff;
    c = (5 * c + d0) | 0; // carry out of 2^130 wraps to limb 0 times 5
    d0 = c & 0x1fff;
    d1 += c >>> 13;
    h0 = d0; h1 = d1; h2 = d2; h3 = d3; h4 = d4; h5 = d5; h6 = d6; h7 = d7; h8 = d8; h9 = d9;
  }
  h[0] = h0; h[1] = h1; h[2] = h2; h[3] = h3; h[4] = h4; h[5] = h5; h[6] = h6; h[7] = h7; h[8] = h8; h[9] = h9;
}

function poly1305(msg, key32) {
  const rb = new Uint8Array(16); // copy (never mutate the caller's key), then clamp r &= 0x0ffffffc0ffffffc0ffffffc0fffffff
  rb.set(key32.subarray(0, 16), 0);
  rb[3] &= 15; rb[7] &= 15; rb[11] &= 15; rb[15] &= 15; rb[4] &= 252; rb[8] &= 252; rb[12] &= 252;
  const k0 = le16(rb, 0), k1 = le16(rb, 2), k2 = le16(rb, 4), k3 = le16(rb, 6), k4 = le16(rb, 8), k5 = le16(rb, 10), k6 = le16(rb, 12), k7 = le16(rb, 14);
  const r = [
    k0 & 0x1fff, ((k0 >>> 13) | (k1 << 3)) & 0x1fff, ((k1 >>> 10) | (k2 << 6)) & 0x1fff, ((k2 >>> 7) | (k3 << 9)) & 0x1fff,
    ((k3 >>> 4) | (k4 << 12)) & 0x1fff, (k4 >>> 1) & 0x1fff, ((k4 >>> 14) | (k5 << 2)) & 0x1fff, ((k5 >>> 11) | (k6 << 5)) & 0x1fff,
    ((k6 >>> 8) | (k7 << 8)) & 0x1fff, (k7 >>> 5) & 0x1fff,
  ];
  const h = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const full = msg.length - (msg.length % 16);
  poly1305Blocks(h, r, msg, 0, full, 1 << 11); // full blocks: the appended 1 bit is bit 128 (limb 9, bit 11)
  if (full < msg.length) { // final partial block: bytes || 0x01 || zeros, no 2^128 bit
    const last = new Uint8Array(16);
    last.set(msg.subarray(full), 0);
    last[msg.length - full] = 1;
    poly1305Blocks(h, r, last, 0, 16, 0);
  }
  // Fully carry twice so every limb is < 2^13 (h < 2^130), then subtract p once if h >= p.
  for (let pass = 0; pass < 2; pass++) {
    let c = 0;
    for (let i = 0; i < 10; i++) { h[i] += c; c = h[i] >>> 13; h[i] &= 0x1fff; }
    h[0] += 5 * c;
  }
  const g = new Array(10);
  let c = 5;
  for (let i = 0; i < 10; i++) { g[i] = h[i] + c; c = g[i] >>> 13; g[i] &= 0x1fff; }
  const mask = -c; // c === 1 iff h + 5 >= 2^130, i.e. h >= p: take g = h - p
  for (let i = 0; i < 10; i++) h[i] = (h[i] & ~mask) | (g[i] & mask);
  // Pack 130-bit h into eight 16-bit words (mod 2^128), add s, little-endian out.
  const w = [
    (h[0] | (h[1] << 13)) & 0xffff, ((h[1] >>> 3) | (h[2] << 10)) & 0xffff, ((h[2] >>> 6) | (h[3] << 7)) & 0xffff,
    ((h[3] >>> 9) | (h[4] << 4)) & 0xffff, ((h[4] >>> 12) | (h[5] << 1) | (h[6] << 14)) & 0xffff,
    ((h[6] >>> 2) | (h[7] << 11)) & 0xffff, ((h[7] >>> 5) | (h[8] << 8)) & 0xffff, ((h[8] >>> 8) | (h[9] << 5)) & 0xffff,
  ];
  const out = new Uint8Array(16);
  let f = 0;
  for (let i = 0; i < 8; i++) {
    f = w[i] + le16(key32, 16 + 2 * i) + (f >>> 16);
    out[2 * i] = f; out[2 * i + 1] = f >>> 8;
  }
  return out;
}

function xsalsa20Xor(subkey, nonce8, input) {
  const len = input.length;
  const out = new Uint8Array(len);
  const polyKey = new Uint8Array(32);
  const inp = new Uint8Array(16);
  inp.set(nonce8, 0);
  const j = salsaState(subkey, inp); // counter words j[8], j[9] start at 0
  const ks = new Int32Array(16);
  // Block 0: bytes 0..31 are Poly1305 key, bytes 32..63 XOR first 32 message bytes
  salsa20Words(ks, j, true);
  for (let i = 0; i < 8; i++) w32le(polyKey, i * 4, ks[i]);
  const first = Math.min(32, len);
  for (let i = 0; i < first; i++) out[i] = input[i] ^ (ks[8 + (i >> 2)] >>> ((i & 3) << 3));
  let off = first, ctr = 0;
  while (off < len) {
    ctr++;
    j[8] = ctr | 0; // 64-bit little-endian block counter
    j[9] = Math.floor(ctr / 0x100000000) | 0;
    salsa20Words(ks, j, true);
    if (len - off >= 64) {
      for (let i = 0; i < 16; i++, off += 4) {
        const k = ks[i];
        out[off] = input[off] ^ k;
        out[off + 1] = input[off + 1] ^ (k >>> 8);
        out[off + 2] = input[off + 2] ^ (k >>> 16);
        out[off + 3] = input[off + 3] ^ (k >>> 24);
      }
    } else {
      for (let i = 0; off < len; i++, off++) out[off] = input[off] ^ (ks[i >> 2] >>> ((i & 3) << 3));
    }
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
