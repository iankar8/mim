// Phone companion & approvals channel, home side.
// Every message travels as AES-256-GCM ciphertext; key (k) and channel token live only in the QR/setup link fragment and local secret store.
// Foreground sync runs over Cloudflare Durable Object WebSocket (/v2/chan/ws, ~50ms) with durable /v2/chan/put + /v2/chan/get?after=seq replay fallback.
import { createHash, createPublicKey, verify, randomBytes, webcrypto } from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (s) => createHash('sha256').update(s).digest();

async function aesKey(k) {
  return webcrypto.subtle.importKey('raw', Buffer.from(k, 'base64url'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(k, obj) {
  const iv = randomBytes(12);
  const ct = Buffer.from(
    await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(k), Buffer.from(JSON.stringify(obj)))
  );
  return b64u(Buffer.concat([iv, ct]));
}

export async function open(k, blob) {
  const u = Buffer.from(blob, 'base64url');
  return JSON.parse(
    Buffer.from(
      await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, await aesKey(k), u.subarray(12))
    ).toString()
  );
}

export function verifyDecision(d, cred, rpId, origin) {
  try {
    const cd = Buffer.from(d.clientData, 'base64url');
    const ad = Buffer.from(d.authData, 'base64url');
    const sig = Buffer.from(d.sig, 'base64url');
    const c = JSON.parse(cd.toString());
    if (c.type !== 'webauthn.get' || c.origin !== origin) return 'bad_origin';
    if (c.challenge !== b64u(sha(d.id + '|' + d.verdict + '|' + d.nonce))) return 'bad_challenge';
    if (ad.length < 37 || !ad.subarray(0, 32).equals(sha(rpId))) return 'bad_rp';
    if (!(ad[32] & 1) || !(ad[32] & 4)) return 'no_user_verification';
    const n = ad.readUInt32BE(33);
    if (n !== 0 && n <= (cred.count || 0)) return 'replayed_counter';
    const pub = createPublicKey({ key: Buffer.from(cred.pub, 'base64url'), format: 'der', type: 'spki' });
    if (!verify('sha256', Buffer.concat([ad, sha(cd)]), pub, sig)) return 'bad_signature';
    cred.count = n;
    return null;
  } catch {
    return 'malformed';
  }
}

export function phoneChannel({
  relay,
  store,
  getHome,
  held,
  decide,
  onCommand = null,
  getSnapshot = null,
  connectWs = null,
  log = () => {},
  every = 4000,
}) {
  let cfg = null;
  let loadFailed = false;
  let busy = false;
  let lastSaved = '';
  let stopped = false;
  let ws = null;
  let wsConnected = false;
  let wsReconnectTimer = null;
  let wsBackoffMs = 1000;
  const seenSeq = new Set();
  // IVs (first 16 b64u chars) of our own pushes: an echo of one must never move the phone->Mac cursor past an unread command.
  const ownIv = new Set();

  const tryLoad = () => {
    try {
      cfg = store.get();
      lastSaved = cfg ? JSON.stringify(cfg) : '';
      loadFailed = false;
    } catch (e) {
      loadFailed = true;
      log?.({ outcome: 'phone_store_error', error: String(e?.message || e).slice(0, 120) });
    }
  };
  tryLoad();

  const save = () => {
    const j = JSON.stringify(cfg);
    if (j === lastSaved) return;
    store.set(cfg);
    lastSaved = j;
  };

  const origin = new URL(relay).origin;
  const rpId = new URL(relay).hostname;
  const call = (p, b) => getHome().api(p, b);

  async function put(o) {
    if (!cfg) return;
    const blob = await seal(cfg.k, o);
    ownIv.add(blob.slice(0, 16));
    if (ownIv.size > 500) ownIv.delete(ownIv.values().next().value);
    // Durable append to D1 + immediate DO broadcast; also send directly on active WS if available
    await call('/v2/chan/put?chan=' + cfg.chan, { blob });
  }

  async function handleIncomingObject(o) {
    if (!o || typeof o !== 'object') return;
    if (o.type === 'enroll') {
      if (cfg.cred) {
        log({ outcome: 'phone_rejected', reason: 'already_enrolled' });
        return;
      }
      if (typeof o.cred_id !== 'string' || typeof o.pub !== 'string') {
        log({ outcome: 'phone_rejected', reason: 'bad_enroll' });
        return;
      }
      cfg.cred = { id: o.cred_id, pub: o.pub, count: 0 };
      save();
      log({ outcome: 'phone_enrolled' });
      await put({ type: 'enrolled' });
      if (typeof getSnapshot === 'function') {
        try {
          await put({ type: 'project.snapshot', ...getSnapshot(), at: Date.now() });
        } catch {}
      }
      return;
    }

    if (o.type === 'decision') {
      const ok =
        cfg.cred &&
        cfg.nonces?.[o.id] &&
        cfg.nonces[o.id] === o.nonce &&
        ['approve', 'decline'].includes(o.verdict);
      const why = !ok ? 'unknown_item_or_nonce' : verifyDecision(o, cfg.cred, rpId, origin);
      if (why) {
        log({ id: o.id, outcome: 'phone_decision_rejected', reason: why });
        return;
      }
      delete cfg.nonces[o.id];
      (cfg.done ??= {})[o.id] = 1;
      save();
      const r = await decide(o.id, o.verdict, 'phone');
      log({ id: o.id, outcome: 'phone_decision', verdict: o.verdict, applied: r?.[0] === 200 });
      if (cfg.pushed?.[o.id]) {
        delete cfg.pushed[o.id];
        await put({ type: 'cleared', id: o.id });
      }
      return;
    }

    // Typed companion commands (cmd.dispatch, cmd.go, cmd.steer, cmd.apply, cmd.cancel, cmd.request_preview, cmd.save_rules, cmd.create_project, cmd.realtime_token, cmd.snapshot)
    if (typeof o.type === 'string' && o.type.startsWith('cmd.') && typeof onCommand === 'function') {
      await onCommand(o);
    }
  }

  async function processBlob(seq, blob) {
    if (ownIv.has(String(blob).slice(0, 16))) return;
    if (seq && seenSeq.has(seq)) return;
    if (seq) {
      seenSeq.add(seq);
      if (seenSeq.size > 500) seenSeq.delete(seenSeq.values().next().value);
      if (seq > (cfg.after || 0)) cfg.after = seq;
    }
    let o;
    try {
      o = await open(cfg.k, blob);
    } catch {
      log({ outcome: 'phone_rejected', reason: 'undecryptable' });
      return;
    }
    await handleIncomingObject(o);
  }

  function closeWs() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    wsConnected = false;
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
  }

  function ensureWs() {
    if (stopped || !cfg || !connectWs || ws) return;
    const h = getHome?.();
    // Same home bearer as call()/Home.api, so the relay tags this socket 'mac' and pushes phone->Mac frames to it.
    // If the relay rejects it (401) the socket just backs off and the chan/get poll keeps working.
    const authHeader = typeof h?.authHeader === 'function' ? h.authHeader() : h?.st?.home_token ? 'Bearer ' + h.st.home_token : null;
    const wsUrl =
      relay.replace(/^http/, 'ws').replace(/\/$/, '') +
      '/v2/chan/ws?chan=' +
      encodeURIComponent(cfg.chan) +
      '&token=' +
      encodeURIComponent(cfg.token || '');
    const headers = authHeader ? { authorization: authHeader } : {};
    try {
      const sock = connectWs(wsUrl, { headers });
      ws = sock;
      sock.onopen = () => {
        wsConnected = true;
        wsBackoffMs = 1000;
        // Catch up any missed monotonic replay entries immediately on reconnect
        tick().catch(() => {});
      };
      sock.onmessage = async (ev) => {
        if (!cfg) return;
        try {
          const parsed = JSON.parse(String(ev?.data || ''));
          if (parsed?.blob) {
            await processBlob(parsed.seq || 0, parsed.blob);
            save();
          }
        } catch {}
      };
      sock.onerror = () => {};
      sock.onclose = () => {
        if (ws === sock) ws = null;
        wsConnected = false;
        if (!stopped && cfg) {
          wsReconnectTimer = setTimeout(() => {
            wsReconnectTimer = null;
            ensureWs();
          }, wsBackoffMs);
          wsReconnectTimer.unref?.();
          wsBackoffMs = Math.min(wsBackoffMs * 2, 30_000);
        }
      };
    } catch {
      ws = null;
    }
  }

  async function tick() {
    if (loadFailed) tryLoad();
    if (!cfg || busy) return;
    ensureWs();
    busy = true;
    try {
      const { msgs } = await call('/v2/chan/get?chan=' + cfg.chan + '&after=' + (cfg.after || 0));
      for (const m of msgs || []) {
        await processBlob(m.seq || 0, m.blob);
      }
      if (cfg.cred) {
        cfg.pushed ??= {};
        cfg.nonces ??= {};
        const now = held();
        for (const h of now) {
          if (cfg.pushed[h.id] || cfg.done?.[h.id]) continue;
          const nonce = randomBytes(16).toString('hex');
          cfg.nonces[h.id] = nonce;
          cfg.pushed[h.id] = 1;
          await put({
            type: 'item',
            id: h.id,
            nonce,
            flagged: !!h.flagged,
            file: h.file || null,
            title: h.kind === 'outgoing' ? 'Send to @' + h.to + '?' : '@' + h.from + ' messaged your ' + h.to + ' agent',
            body:
              h.kind === 'outgoing'
                ? 'Your agent wants to send this. Nothing leaves until you approve.'
                : h.flagged
                ? 'This looks like it is trying to instruct your agent. Decline unless you know the sender.'
                : 'Approve to let your agent reply. Nothing is sent until you do.',
            at: Date.now(),
          });
        }
        for (const id of Object.keys(cfg.pushed)) {
          if (!now.some((h) => h.id === id)) {
            delete cfg.pushed[id];
            delete cfg.nonces[id];
            await put({ type: 'cleared', id });
          }
        }
      }
      save();
    } catch (e) {
      log({ outcome: 'phone_poll_error', error: String(e.message).slice(0, 100) });
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, every);
  timer.unref?.();
  if (cfg) ensureWs();

  return {
    state: () => (cfg ? { enrolled: !!cfg.cred } : null),
    wsState: () => ({ ws_connected: wsConnected, chan: cfg?.chan || null }),
    async pushEvent(o) {
      if (!cfg) return false;
      try {
        await put(o);
        return true;
      } catch (e) {
        log({ outcome: 'phone_push_error', error: String(e.message || e).slice(0, 100) });
        return false;
      }
    },
    async enroll() {
      if (cfg) await this.revoke();
      const chan = b64u(randomBytes(18));
      const token = b64u(randomBytes(24));
      const k = b64u(randomBytes(32));
      await call('/v2/chan/create', { chan, token_hash: sha(token).toString('hex') });
      cfg = { chan, token, k, after: 0, pushed: {}, nonces: {}, cred: null };
      save();
      ensureWs();
      return relay.replace(/\/$/, '') + '/approve#c=' + chan + '&t=' + token + '&k=' + k;
    },
    async revoke() {
      closeWs();
      if (!cfg) return;
      try {
        await call('/v2/chan/delete', { chan: cfg.chan });
      } catch {}
      cfg = null;
      lastSaved = '';
      store.del();
      log({ outcome: 'phone_revoked' });
    },
    tick,
    stop: () => {
      stopped = true;
      clearInterval(timer);
      closeWs();
    },
  };
}
