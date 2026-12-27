// client/aim.mjs fast Poly1305 (13-bit limbs) + int32 Salsa20 core: known-answer vectors and a differential test
// against a frozen copy of the previous BigInt Poly1305 / Uint32Array Salsa20 code. Wire format must stay bit-for-bit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as A from '../client/aim.mjs';

// Load the module's private primitives from a temporary copy with one extra export line (no API change in aim.mjs).
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aim-crypto-fast-'));
const tmpFile = path.join(tmpDir, 'aim-internals.mjs');
writeFileSync(tmpFile, readFileSync(new URL('../client/aim.mjs', import.meta.url), 'utf8') +
  '\nexport { poly1305, xsalsa20Xor, hsalsa20, secretboxEncrypt, secretboxDecrypt, boxSharedKey };\n');
const N = await import(tmpFile);
rmSync(tmpDir, { recursive: true, force: true });

// ---- Frozen copy of the previous implementation (client/aim.mjs before the fast rewrite) ----
const Old = (() => {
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
  function hsalsa20(key, nonce16) { const out = new Uint8Array(32); salsaCore(out, nonce16, key, true); return out; }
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
    res.set(tag, 0); res.set(ct, 16);
    return res;
  }
  function secretboxDecrypt(boxed, nonce, key) {
    if (boxed.length < 16) return null;
    const sub = hsalsa20(key, nonce.subarray(0, 16));
    const tag = boxed.subarray(0, 16), ct = boxed.subarray(16);
    const blk0 = new Uint8Array(64), inp = new Uint8Array(16);
    inp.set(nonce.subarray(16, 24), 0);
    salsaCore(blk0, inp, sub, false);
    const expected = poly1305(ct, blk0.subarray(0, 32));
    if (!timingSafeEqual(tag, expected)) return null;
    return xsalsa20Xor(sub, nonce.subarray(16, 24), ct).out;
  }
  return { poly1305, xsalsa20Xor, hsalsa20, secretboxEncrypt, secretboxDecrypt };
})();

const hex = (u) => Buffer.from(u).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const same = (a, b, msg) => assert.equal(hex(a), hex(b), msg);

test('Poly1305 RFC 8439 vectors (2.5.2 and Appendix A.3)', () => {
  const ietf = (s) => Buffer.from(s).toString('hex');
  const vectors = [
    ['85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b', ietf('Cryptographic Forum Research Group'), 'a8061dc1305136c6c22b8baf0c0127a9'],
    ['00'.repeat(32), '00'.repeat(64), '00'.repeat(16)],
    ['1c9240a5eb55d38af333888604f6b5f0473917c1402b80099dca5cbc207075c0', ietf("'Twas brillig, and the slithy toves\nDid gyre and gimble in the wabe:\nAll mimsy were the borogoves,\nAnd the mome raths outgrabe."), '4541669a7eaaee61e708dc7cbcc5eb62'],
    ['02' + '00'.repeat(31), 'ff'.repeat(16), '03' + '00'.repeat(15)],
    ['02' + '00'.repeat(15) + 'ff'.repeat(16), '02' + '00'.repeat(15), '03' + '00'.repeat(15)],
    ['01' + '00'.repeat(31), 'ff'.repeat(16) + 'f0' + 'ff'.repeat(15) + '11' + '00'.repeat(15), '05' + '00'.repeat(15)],
    ['01' + '00'.repeat(31), 'ff'.repeat(16) + 'fb' + 'fe'.repeat(15) + '01'.repeat(16), '00'.repeat(16)],
    ['02' + '00'.repeat(31), 'fd' + 'ff'.repeat(15), 'fa' + 'ff'.repeat(15)],
    ['01' + '00'.repeat(7) + '04' + '00'.repeat(23), 'e33594d7505e43b900000000000000003394d7505e4379cd01000000000000000000000000000000000000000000000001000000000000000000000000000000', '14000000000000005500000000000000'],
    ['01' + '00'.repeat(7) + '04' + '00'.repeat(23), 'e33594d7505e43b900000000000000003394d7505e4379cd010000000000000000000000000000000000000000000000', '13000000000000000000000000000000'],
  ];
  for (const [k, m, t] of vectors) {
    assert.equal(hex(N.poly1305(unhex(m), unhex(k))), t, 'new poly1305 ' + t);
    assert.equal(hex(Old.poly1305(unhex(m), unhex(k))), t, 'frozen old poly1305 ' + t);
  }
  const key = randomBytes(32), copy = Buffer.from(key);
  N.poly1305(randomBytes(100), key);
  assert.ok(copy.equals(key), 'poly1305 must not clamp the caller key in place');
});

// NaCl tests/secretbox.c + tests/box.c (crypto_box_beforenm = HSalsa20(X25519(alice_sk, bob_pk), 0)).
const FIRSTKEY = '1b27556473e985d462cd51197a9a46c76009549eac6474f206c4ee0844f68389';
const NONCE = '69696ee955b62b73cd62bda875fc73d68219e0036b7a0b37';
const M131 = 'be075fc53c81f2d5cf141316ebeb0c7b5228c52a4c62cbd44b66849b64244ffce5ecbaaf33bd751a1ac728d45e6c61296cdc3c01233561f41db66cce314adb310e3be8250c46f06dceea3a7fa1348057e2f6556ad6b1318a024a838f21af1fde048977eb48f59ffd4924ca1c60902e52f0a089bc76897040e082f937763848645e0705';
const C147 = 'f3ffc7703f9400e52a7dfb4b3d3305d98e993b9f48681273c29650ba32fc76ce48332ea7164d96a4476fb8c531a1186ac0dfc17c98dce87b4da7f011ec48c97271d2c20f9b928fe2270d6fb863d51738b48eeee314a7cc8ab932164548e526ae90224368517acfeabd6bb3732bc0e9da99832b61ca01b6de56244a9e88d5f9b37973f622a43d14a6599b1f654cb45a74e355a5';

test('NaCl/libsodium secretbox + box vectors', () => {
  assert.equal(hex(N.secretboxEncrypt(unhex(M131), unhex(NONCE), unhex(FIRSTKEY))), C147);
  assert.equal(hex(N.secretboxDecrypt(unhex(C147), unhex(NONCE), unhex(FIRSTKEY))), M131);
  const shared = unhex('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742');
  assert.equal(hex(N.hsalsa20(shared, new Uint8Array(16))), FIRSTKEY);
  const aliceSk = unhex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const bobPk = unhex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
  assert.equal(hex(N.boxSharedKey(bobPk, aliceSk)), FIRSTKEY);
  // Same vector through the public file API (unlockFile takes key/nonce/hash from the sealed message).
  const b64 = (h) => Buffer.from(unhex(h)).toString('base64');
  const att = { key: b64(FIRSTKEY), nonce: b64(NONCE), sha256: createHash('sha256').update(unhex(M131)).digest('hex') };
  assert.equal(hex(A.unlockFile(unhex(C147), att)), M131);
  const bad = unhex(C147); bad[bad.length - 1] ^= 1;
  assert.throws(() => A.unlockFile(bad, att), /wrong secret key/);
});

// Byte-identical secretbox output (tag + ciphertext) and old ciphertext opening with new code; `full` also checks
// poly1305 under an unrelated random key and new ciphertext opening with the frozen old code (slower, BigInt).
function checkCase(n, full) {
  const key = randomBytes(32), nonce = randomBytes(24), msg = randomBytes(n);
  const fresh = N.secretboxEncrypt(msg, nonce, key), frozen = Old.secretboxEncrypt(msg, nonce, key);
  if (!timingSafeEqual(fresh, frozen)) assert.fail('secretbox mismatch at length ' + n);
  const a = N.secretboxDecrypt(frozen, nonce, key);
  if (!a || !timingSafeEqual(a, msg)) assert.fail('new code failed to open old ciphertext at length ' + n);
  if (!full) return;
  const pk = randomBytes(32);
  if (!timingSafeEqual(N.poly1305(msg, pk), Old.poly1305(msg, pk))) assert.fail('poly1305 mismatch at length ' + n);
  const b = Old.secretboxDecrypt(fresh, nonce, key);
  if (!b || !timingSafeEqual(b, msg)) assert.fail('old code failed to open new ciphertext at length ' + n);
}

test('differential vs frozen old code: edge lengths, 10,000 random lengths 0-20,000, multi-MB', () => {
  for (const n of [0, 1, 15, 16, 17, 31, 32, 33, 63, 64, 65, 95, 96, 97, 127, 128, 129]) checkCase(n, true);
  for (let i = 0; i < 10000; i++) checkCase(randomInt(0, 20001), i % 20 === 0);
  checkCase(2 * 1048576 + 7, true);
});

test('differential: adversarial Poly1305 keys and messages (carry/reduction extremes)', () => {
  const ones = new Uint8Array(32).fill(0xff); // r clamps to its maximum, s = 2^128 - 1
  const rMaxS0 = new Uint8Array(32); rMaxS0.fill(0xff, 0, 16);
  const rOne = new Uint8Array(32); rOne[0] = 1;
  for (const key of [ones, rMaxS0, rOne, new Uint8Array(32)]) {
    for (const n of [0, 1, 15, 16, 17, 32, 33, 64, 1000, 4096, 4099]) {
      for (const fill of [0x00, 0xff, 0xfe, 0x01]) {
        const m = new Uint8Array(n).fill(fill);
        same(N.poly1305(m, key), Old.poly1305(m, key), `key ${hex(key.subarray(0, 2))} fill ${fill} len ${n}`);
      }
    }
  }
  for (let i = 0; i < 300; i++) { // random keys with max-limb messages
    const key = randomBytes(32), m = new Uint8Array(randomInt(0, 600)).fill(0xff);
    same(N.poly1305(m, key), Old.poly1305(m, key));
  }
});

test('HSalsa20 / XSalsa20 keystream match the frozen old core', () => {
  for (let i = 0; i < 500; i++) {
    const k = randomBytes(32), n16 = randomBytes(16), n8 = randomBytes(8), m = randomBytes(randomInt(0, 700));
    same(N.hsalsa20(k, n16), Old.hsalsa20(k, n16));
    const x = N.xsalsa20Xor(k, n8, m), y = Old.xsalsa20Xor(k, n8, m);
    same(x.out, y.out); same(x.polyKey, y.polyKey);
  }
});

test('public API round trips: lockFile -> unlockFile, seal -> open, tamper rejected', () => {
  for (const n of [0, 1, 16, 17, 65, 100000, 1048576 + 3]) {
    const bytes = randomBytes(n);
    const L = A.lockFile(bytes);
    assert.equal(L.cipher.length, n + 16);
    same(A.unlockFile(L.cipher, L), bytes);
    same(Old.secretboxDecrypt(L.cipher, new Uint8Array(Buffer.from(L.nonce, 'base64')), new Uint8Array(Buffer.from(L.key, 'base64'))), bytes, 'frozen old code opens new lockFile output');
    const t = new Uint8Array(L.cipher); t[t.length - 1] ^= 1;
    assert.throws(() => A.unlockFile(t, L), /wrong secret key/);
  }
  const dev = A.newDevice();
  for (const text of ['', 'hi', 'x'.repeat(8000), 'héllo ✓ '.repeat(400)]) {
    const env = A.seal(dev, { handle: 'a', agent: 'me', home: 'h' }, { handle: 'a', agent: 'claude' }, dev.box_pub, { text });
    assert.equal(A.open(dev, env, dev.sign_pub).body.text, text);
    const raw = Buffer.from(env.ct, 'base64'); raw[raw.length - 1] ^= 1;
    assert.throws(() => A.open(dev, { ...env, ct: raw.toString('base64') }, dev.sign_pub), /Failed to open/);
  }
});
