// Minimal Node http/https/tls transport used instead of global fetch/WebSocket so the daemon avoids loading undici/llhttp.wasm (~25 MB RSS saving).
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { createHash, randomBytes } from 'node:crypto';

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 2, maxCachedSessions: 8 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
httpsAgent.on('free', (s) => s.unref?.());
httpAgent.on('free', (s) => s.unref?.());
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function toHeaderObj(h) {
  const out = {};
  if (!h) return out;
  if (typeof h.forEach === 'function') {
    h.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
  } else if (Array.isArray(h)) {
    for (const [k, v] of h) if (k != null && v !== undefined) out[String(k).toLowerCase()] = String(v);
  } else if (typeof h === 'object') {
    for (const [k, v] of Object.entries(h)) if (v !== undefined) out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

function toBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(String(body), 'utf8');
}

function abortErr() {
  return Object.assign(new Error('This operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

export function httpFetch(rawUrl, opts = {}, _hops = 0) {
  const signal = opts.signal;
  if (signal?.aborted) return Promise.reject(abortErr());
  let u;
  try { u = new URL(String(rawUrl)); } catch (e) { return Promise.reject(e); }
  const isHttps = u.protocol === 'https:';
  if (!isHttps && u.protocol !== 'http:') return Promise.reject(new Error('Unsupported protocol: ' + u.protocol));
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = toHeaderObj(opts.headers);
  const payload = method === 'GET' || method === 'HEAD' ? null : toBodyBuffer(opts.body);
  if (payload && headers['content-length'] === undefined) headers['content-length'] = String(payload.byteLength);

  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      try { req?.destroy(); } catch {}
      fail(abortErr());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const lib = isHttps ? https : http;
    req = lib.request(u, {
      method,
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
    }, (res) => {
      const code = res.statusCode || 0;
      const loc = res.headers.location;
      if (loc && _hops < 3 && (code === 301 || code === 302 || code === 303 || code === 307 || code === 308)) {
        res.resume();
        cleanup();
        settled = true;
        const nextUrl = new URL(loc, u);
        const nextHeaders = { ...headers };
        if (nextUrl.origin !== u.origin) delete nextHeaders.authorization;
        const downgrade = code === 301 || code === 302 || code === 303;
        const nextOpts = {
          ...opts,
          method: downgrade && method !== 'HEAD' ? 'GET' : method,
          headers: nextHeaders,
          body: downgrade ? undefined : opts.body,
        };
        resolve(httpFetch(nextUrl.href, nextOpts, _hops + 1));
        return;
      }
      // A caller may need backoff headers even if the response body fails.
      if (opts.onHeaders) {
        try { opts.onHeaders(code, res.headers); }
        catch (e) { res.destroy(); fail(e); return; }
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (e) => fail(Object.assign(new Error('fetch failed: ' + (e.message || e)), { cause: e, code: e.code })));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        const resHeaders = res.headers;
        resolve({
          ok: code >= 200 && code < 300,
          status: code,
          headers: {
            get(k) {
              const v = resHeaders[String(k).toLowerCase()];
              return Array.isArray(v) ? v.join(', ') : (v ?? null);
            },
          },
          async text() { return buf.toString('utf8'); },
          async json() { return JSON.parse(buf.toString('utf8')); },
          async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
        });
      });
    });
    if (opts.onSocket) req.once('socket', (socket) => {
      if (settled) return;
      // Only requests queued for this socket's origin compete for it.
      const { agent } = req;
      const waiting = () => Object.keys(agent.requests).some(key =>
        agent.sockets[key]?.includes(socket) && agent.requests[key].some(r => !r.destroyed));
      try { opts.onSocket(waiting); }
      catch (e) { req.destroy(); fail(e); }
    });
    req.on('error', (e) => fail(Object.assign(new Error('fetch failed: ' + (e.message || e)), { cause: e, code: e.code })));
    if (payload) req.write(payload);
    req.end();
  });
}

function sendWsFrame(sock, opcode, payload = Buffer.alloc(0)) {
  if (!sock || sock.destroyed) return;
  const len = payload.length;
  const mask = randomBytes(4);
  const hdrLen = len < 126 ? 2 : 4;
  const frame = Buffer.allocUnsafe(hdrLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  }
  mask.copy(frame, hdrLen);
  for (let i = 0; i < len; i++) frame[hdrLen + 4 + i] = payload[i] ^ mask[i & 3];
  try { sock.write(frame); } catch {}
}

export function connectWs(rawUrl, { headers = {} } = {}) {
  const u = new URL(String(rawUrl));
  const isTls = u.protocol === 'wss:';
  if (!isTls && u.protocol !== 'ws:') throw new Error('Unsupported WebSocket protocol: ' + u.protocol);
  const port = Number(u.port) || (isTls ? 443 : 80);
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');

  const ws = { onopen: null, onmessage: null, onclose: null, onerror: null, close() {} };
  let closed = false;
  let upgraded = false;
  let buf = Buffer.alloc(0);
  let fragOp = 0;
  let fragChunks = [];
  let fragBytes = 0;

  const emitClose = () => {
    if (closed) return;
    closed = true;
    buf = Buffer.alloc(0);
    fragChunks = [];
    fragBytes = 0;
    ws.onclose?.();
  };
  const fail = (err) => {
    if (closed) return;
    try { sock.destroy(); } catch {}
    ws.onerror?.(err);
    emitClose();
  };

  const sock = isTls
    ? tls.connect({ host: u.hostname, port, servername: u.hostname })
    : net.connect({ host: u.hostname, port });

  ws.send = (data) => {
    if (closed || !upgraded) return false;
    try {
      sendWsFrame(sock, 0x1, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
      return true;
    } catch {
      return false;
    }
  };
  ws.close = () => {
    if (closed) return;
    if (upgraded) sendWsFrame(sock, 0x8, Buffer.alloc(0));
    try { sock.end(); } catch {}
    try { sock.unref(); } catch {}
    setTimeout(() => { try { sock.destroy(); } catch {} }, 250).unref?.();
    emitClose();
  };

  sock.setKeepAlive(true, 30000);
  sock.setTimeout(15000, () => { if (!upgraded) fail(new Error('WebSocket handshake timeout')); });

  const cleanHeaders = [];
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    const sk = String(k).replace(/[\r\n:]/g, '');
    const sv = String(v).replace(/[\r\n]/g, '');
    if (sk) cleanHeaders.push(`${sk}: ${sv}`);
  }
  const reqPath = (u.pathname || '/') + (u.search || '');
  const hs = [
    `GET ${reqPath} HTTP/1.1`,
    `Host: ${u.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    ...cleanHeaders,
    '',
    '',
  ].join('\r\n');

  const onConnect = () => { try { sock.write(hs); } catch (e) { fail(e); } };
  if (isTls) sock.once('secureConnect', onConnect);
  else sock.once('connect', onConnect);

  const drainFrames = () => {
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2), lo = buf.readUInt32BE(6);
        len = hi * 4294967296 + lo;
        off = 10;
      }
      if (len > 4 * 1048576) { fail(new Error('WebSocket frame too large')); return; }
      const total = off + (masked ? 4 : 0) + len;
      if (buf.length < total) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), total);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        const copy = Buffer.from(payload);
        for (let i = 0; i < copy.length; i++) copy[i] ^= mask[i & 3];
        payload = copy;
      }
      buf = buf.length === total ? Buffer.alloc(0) : Buffer.from(buf.subarray(total));

      if (op === 0x8) {
        try { sock.end(); } catch {}
        emitClose();
        return;
      }
      if (op === 0x9) {
        sendWsFrame(sock, 0xA, payload.subarray(0, 125));
        continue;
      }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x2 || op === 0x0) {
        if (op !== 0x0) { fragOp = op; fragChunks = []; fragBytes = 0; }
        fragBytes += payload.length;
        if (fragBytes > 4 * 1048576) { fail(new Error('WebSocket message too large')); return; }
        fragChunks.push(Buffer.from(payload));
        if (fin) {
          const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
          fragChunks = [];
          fragBytes = 0;
          const outOp = fragOp;
          fragOp = 0;
          ws.onmessage?.({ data: outOp === 0x1 ? full.toString('utf8') : full });
        }
      }
    }
  };

  sock.on('data', (chunk) => {
    if (closed) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (!upgraded) {
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (buf.length > 16384) fail(new Error('WebSocket header too large'));
        return;
      }
      const head = buf.subarray(0, idx).toString('utf8');
      buf = buf.subarray(idx + 4);
      const lines = head.split('\r\n');
      const statusLine = lines[0] || '';
      if (!/^HTTP\/1\.[01]\s+101\b/i.test(statusLine)) {
        fail(new Error('WebSocket upgrade rejected: ' + statusLine));
        return;
      }
      let accept = '';
      for (let i = 1; i < lines.length; i++) {
        const ci = lines[i].indexOf(':');
        if (ci > 0 && lines[i].slice(0, ci).trim().toLowerCase() === 'sec-websocket-accept') {
          accept = lines[i].slice(ci + 1).trim();
        }
      }
      if (accept !== expectedAccept) {
        fail(new Error('WebSocket invalid Sec-WebSocket-Accept'));
        return;
      }
      upgraded = true;
      sock.setTimeout(0);
      ws.onopen?.();
    }
    if (buf.length) drainFrames();
  });

  sock.on('error', (e) => fail(e));
  sock.on('close', () => emitClose());
  sock.on('end', () => emitClose());
  return ws;
}
