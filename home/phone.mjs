// Phone companion & approvals channel, home side.
// Every message travels as AES-256-GCM ciphertext; key (k) and channel token live only in the QR/setup link fragment and local secret store.
// A live WebSocket wakes ordered /v2/chan/get?after=seq replay. Polls also cover missed broadcasts.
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

export function withPhoneTimeout(fetchImpl) {
  return (url, options) => fetchImpl(url, { ...options, signal: AbortSignal.timeout(15_000) });
}

export function phoneChannel({
  relay,
  store,
  getHome,
  held,
  decide,
  onCommand = null,
  getRun = null,
  getSnapshot = null,
  // Cheap, in-memory run summaries. Without it the timer keeps reading every tick.
  listRuns = null,
  connectWs = null,
  log = () => {},
  every = 4000,
  // While the owner-tagged socket is open and nothing is pending, the timer's network read is a safety net.
  safetyEvery = 30_000,
}) {
  let cfg = null;
  let pairing = null;
  let loadFailed = false;
  let polling = null;
  let receiving = Promise.resolve();
  let wake = null;
  let lastSaved = '';
  let savedAfter = 0;
  let stopped = false;
  let ws = null;
  let wsConnected = false;
  let wsReconnectTimer = null;
  let wsBackoffMs = 1000;
  // Set when the socket opened with the home bearer; cleared if it echoes our own push (tagged 'phone').
  let wsMac = false;
  // Start time of the last replay() that finished, and for which session.
  let readAt = 0;
  let readFor = null;
  // Direct (socket-only) messages can precede a durable copy. Sequence alone
  // isn't proof that a later row is the same command.
  const direct = new Set();
  const pending = new Map();
  const recent = new Map();
  const frameId = blob => b64u(sha(blob));
  // The relay permits 1,200 puts/hour and 48,000 bytes per sealed row. Retain
  // a full burst of small notifications, leaving room for socket-only frames
  // within the original 500 x 65,536-byte ChanHub payload budget.
  const frameLimit = 1200 + 500;
  // Retrying one sealed command can append it at multiple durable sequences.
  // A newly sealed command is distinct even if it reuses the same request ID.
  const completed = new Set();
  // Background commands can finish their work while the reply is still
  // being sent. A retry of the same sealed payload shares that attempt.
  const inFlight = new Set();
  const restartLimit = 16;
  let actionDigests = [];
  function rememberAction(id) {
    if (completed.has(id)) return;
    completed.add(id);
    if (completed.size > frameLimit) completed.delete(completed.values().next().value);
    actionDigests = [...actionDigests, id].slice(-restartLimit);
  }
  let pendingBytes = 0;
  function forgetPending(id) {
    const blob = pending.get(id);
    if (blob) {
      pendingBytes -= Buffer.byteLength(blob);
      pending.delete(id);
    }
  }
  // IVs (first 16 b64u chars) of our own pushes: an echo of one must never move the phone->Mac cursor past an unread command.
  const ownIv = new Set();
  // An open socket can still miss a frame. While a late Cancel, Apply, Go or
  // approval could let unwanted work start or continue, keep the short read.
  // Unknown or missing state counts as pending.
  const endStates = new Set(['DONE', 'FAILED', 'CANCELLED']);
  function nothingPending() {
    try {
      const h = held();
      if (!Array.isArray(h) || h.length) return false;
      const runs = listRuns?.();
      return Array.isArray(runs) && runs.every((r) => endStates.has(r?.status));
    } catch {
      return false;
    }
  }

  const tryLoad = () => {
    try {
      cfg = store.get();
      if (cfg?.actionDigests !== undefined) {
        const stored = Array.isArray(cfg.actionDigests) ? cfg.actionDigests : [];
        for (const id of stored.slice(-restartLimit)) {
          if (typeof id === 'string' && /^[\w-]{43}$/.test(id)) rememberAction(id);
        }
        cfg.actionDigests = actionDigests;
      }
      lastSaved = cfg ? JSON.stringify(cfg) : '';
      savedAfter = cfg?.after || 0;
      loadFailed = false;
    } catch (e) {
      loadFailed = true;
      log?.({ outcome: 'phone_store_error', error: String(e?.message || e).slice(0, 120) });
    }
  };
  tryLoad();

  const save = () => {
    // Save with the cursor. A background action finishing later is included
    // on the next checkpoint, never before the handler accepts it.
    if (actionDigests.length && (cfg.after || 0) !== savedAfter) cfg.actionDigests = actionDigests;
    const j = JSON.stringify(cfg);
    if (j === lastSaved) return;
    store.set(cfg);
    lastSaved = j;
    savedAfter = cfg.after || 0;
  };

  const origin = new URL(relay).origin;
  const rpId = new URL(relay).hostname;
  const call = (p, b) => getHome().api(p, b);

  const active = session => !stopped && session && session === cfg;

  async function put(o) {
    const session = cfg;
    if (!active(session)) return false;
    const blob = await seal(session.k, o);
    if (!active(session)) return false;
    ownIv.add(blob.slice(0, 16));
    if (ownIv.size > frameLimit) ownIv.delete(ownIv.values().next().value);
    await call('/v2/chan/put?chan=' + session.chan, { blob });
    return true;
  }

  async function pushEvent(o) {
    try {
      return await put(o);
    } catch (e) {
      log({ outcome: 'phone_push_error', error: String(e.message || e).slice(0, 100) });
      return false;
    }
  }

  async function handleIncomingObject(o, session, id) {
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
      if (active(session) && typeof getSnapshot === 'function') {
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
      if (active(session) && cfg.pushed?.[o.id]) {
        delete cfg.pushed[o.id];
        await put({ type: 'cleared', id: o.id });
      }
      return;
    }

    // Typed companion commands (cmd.dispatch, cmd.go, cmd.steer, cmd.apply, cmd.cancel, cmd.request_preview, cmd.save_rules, cmd.create_project, cmd.realtime_token, cmd.snapshot)
    if (typeof o.type === 'string' && o.type.startsWith('cmd.') && typeof onCommand === 'function') {
      if (inFlight.has(id)) return;
      // go() marks the run active synchronously. Don't launch another worker or
      // apply incomplete work while that run is active. Steer and cancel stay live.
      if ((o.type === 'cmd.go' || o.type === 'cmd.apply') &&
          ['PLANNING', 'RUNNING', 'REVIEWING'].includes(getRun?.(o.run_id)?.status)) {
        await pushEvent({ type: 'cmd.error', req_id: o.req_id, error: 'Run is still in progress.' });
        return;
      }
      let rejected = false;
      const action = { digest: id, active: () => active(session) };
      const result = onCommand(o, async event => {
        // Apply conflicts and token service failures return ordinary replies
        // with ok:false instead of throwing. They are safe to retry.
        if (event?.type === 'cmd.error' || event?.ok === false) rejected = true;
        return active(session) && pushEvent(event);
      }, action);
      const completedAction = () => {
        if (active(session) && !rejected && o.type !== 'cmd.snapshot' && o.type !== 'cmd.request_preview') {
          rememberAction(id);
        }
      };
      // These replies can wait on a worker or a separate network service.
      if (o.type === 'cmd.go' || o.type === 'cmd.realtime_token') {
        inFlight.add(id);
        const finished = Promise.resolve(result).then(completedAction)
          .catch(() => log({ outcome: 'phone_command_error', type: o.type }))
          .finally(() => { if (active(session)) inFlight.delete(id); });
        // Wait for durable admission, never for the worker or the network reply.
        if (action.started) {
          try { await action.started; }
          catch (err) {
            // Clear the in-flight entry before a queued wake retries this row.
            await finished;
            throw err;
          }
        }
      } else {
        await result;
        completedAction();
      }
    }
  }

  async function processBlob(session, blob, id) {
    let o;
    try {
      o = await open(session.k, blob);
    } catch {
      log({ outcome: 'phone_rejected', reason: 'undecryptable' });
      return false;
    }
    if (!active(session)) return false;
    await handleIncomingObject(o, session, id);
    return o;
  }

  function pollError(e) {
    log({ outcome: 'phone_poll_error', error: String(e?.message || e).slice(0, 100) });
    return false;
  }

  // Polls, reconnects and live frames share one consumer with at most one
  // follow-up read. A failed read leaves pending frames for the next attempt.
  function wakeReplay(session, required = true) {
    if (wake) {
      if (required) wake.required = true;
      return wake.promise;
    }
    const request = { required };
    receiving = receiving.then(async () => {
      if (!active(session)) return false;
      wake = null;
      // The active read may have covered every queued notification. Polls,
      // reconnects and overflow still require a read even if the queue emptied.
      if (request.required || pending.size) await replay(session);
      return true;
    }).catch(pollError);
    request.promise = receiving;
    wake = request;
    return receiving;
  }

  async function replay(session) {
    // A read that fails or is still running doesn't count: the next tick reads.
    const started = Date.now();
    readFor = null;
    // A failed checkpoint must be retried before dispatching more actions.
    // Keep the in-memory cursor so recovery here doesn't repeat the last one.
    if ((session.after || 0) !== savedAfter) save();
    // Only frames already here before the read can be classified as socket-only.
    // A later broadcast may be newer than the snapshot returned by this GET.
    const snapshot = [...pending.keys()];
    while (active(session)) {
      const after = session.after || 0;
      const { msgs } = await call('/v2/chan/get?chan=' + session.chan + '&after=' + after);
      if (!Array.isArray(msgs)) throw new Error('Invalid phone replay response');
      let prev = after;
      for (const { seq, blob } of msgs) {
        if (!Number.isSafeInteger(seq) || seq <= prev || !blob || typeof blob !== 'string') {
          throw new Error('Invalid phone replay row');
        }
        prev = seq;
      }
      for (const { seq, blob } of msgs) {
        if (!active(session)) return;
        const id = frameId(blob);
        const matched = direct.delete(id);
        const delivered = matched || completed.has(id) ? null : await processBlob(session, blob, id);
        if (!active(session)) return;
        forgetPending(id);
        recent.set(seq, id);
        if (recent.size > frameLimit) recent.delete(recent.keys().next().value);
        session.after = seq;
        // Checkpoint actions before starting the next row. A crash within
        // an action can still repeat it. Read-only replies can share a write.
        if (matched || (delivered && delivered.type !== 'cmd.snapshot' && delivered.type !== 'cmd.request_preview')) save();
      }
      if (!active(session)) return;
      save();
      if (msgs.length < 50) break;
    }
    // ChanHub also forwards direct socket messages. They do not own a durable
    // sequence. Keep them through transient errors without changing the cursor.
    for (const id of snapshot) {
      if (!active(session)) return;
      const blob = pending.get(id);
      if (!blob) continue;
      const ok = await processBlob(session, blob, id);
      if (!active(session)) return;
      forgetPending(id);
      if (ok) {
        direct.add(id);
        if (direct.size > frameLimit) direct.delete(direct.values().next().value);
      }
    }
    if (active(session)) {
      readFor = session;
      readAt = started;
    }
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
      const session = cfg;
      const sock = connectWs(wsUrl, { headers });
      ws = sock;
      sock.onopen = () => {
        if (ws !== sock || !active(session)) return;
        wsConnected = true;
        wsMac = !!authHeader;
        wsBackoffMs = 1000;
        // Catch up any missed monotonic replay entries immediately on reconnect
        if (polling) wakeReplay(session);
        else tick();
      };
      sock.onmessage = async (ev) => {
        if (ws !== sock || !active(session)) return;
        try {
          const parsed = JSON.parse(String(ev?.data || ''));
          // Only a 'phone'-tagged socket gets our own pushes back. It won't carry commands.
          if (typeof parsed?.blob === 'string' && ownIv.has(parsed.blob.slice(0, 16))) wsMac = false;
          if (typeof parsed?.blob === 'string' && parsed.blob && !ownIv.has(parsed.blob.slice(0, 16))) {
            const seq = parsed.seq ?? 0;
            if (!Number.isSafeInteger(seq) || seq < 0) return;
            const id = frameId(parsed.blob);
            if (direct.has(id) || completed.has(id)) {
              // A new sequence can also follow a missed, unrelated command.
              if (seq > (session.after || 0)) return wakeReplay(session);
              return;
            }
            if (seq && seq <= session.after && (!recent.has(seq) || recent.get(seq) === id)) return;
            if (!seq && [...recent.values()].includes(id)) return;
            if (pending.has(id)) return receiving;
            const bytes = Buffer.byteLength(parsed.blob);
            const mayBeDurable = seq > 0 && bytes <= 48000;
            if (pending.size >= frameLimit || pendingBytes + bytes > 500 * (mayBeDurable ? 48000 : 65536)) {
              log({ outcome: 'phone_frame_overflow' });
              return wakeReplay(session);
            }
            pending.set(id, parsed.blob);
            pendingBytes += bytes;
            return wakeReplay(session, false);
          }
        } catch {}
      };
      sock.onerror = () => {};
      sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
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

  async function tick(scheduled = false) {
    if (loadFailed && !pairing) tryLoad();
    if (!active(cfg) || polling) return polling;
    ensureWs();
    const session = cfg;
    // Each live frame wakes its own ordered read, so with the owner-tagged socket
    // open and nothing pending the timer only reads every safetyEvery. Held
    // approval pushes keep every. Wall time counts sleep; a clock set backwards reads at once.
    const age = Date.now() - readAt;
    const read = !scheduled || !wsConnected || !wsMac || readFor !== session || age < 0 || age >= safetyEvery ||
      !nothingPending();
    // Outbound notices can wait on the network without blocking inbound reads.
    polling = (read ? wakeReplay(session) : receiving.then(() => true)).then(async ok => {
      if (!ok || !active(session)) return;
      if (cfg.cred) {
        cfg.pushed ??= {};
        cfg.nonces ??= {};
        const now = held();
        for (const h of now) {
          if (!active(session)) return;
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
        for (const id of Object.keys(session.pushed)) {
          if (!active(session)) return;
          if (!now.some((h) => h.id === id)) {
            delete cfg.pushed[id];
            delete cfg.nonces[id];
            await put({ type: 'cleared', id });
          }
        }
      }
      if (active(session)) save();
    }).catch(pollError).finally(() => { if (cfg === session) polling = null; });
    return polling;
  }

  async function revokeCurrent() {
    if (!cfg) return;
    const session = cfg;
    cfg = null;
    closeWs();
    receiving = Promise.resolve();
    polling = null;
    wake = null;
    pending.clear();
    pendingBytes = 0;
    recent.clear();
    direct.clear();
    completed.clear();
    inFlight.clear();
    actionDigests = [];
    ownIv.clear();
    lastSaved = '';
    store.del();
    try {
      await call('/v2/chan/delete', { chan: session.chan });
    } catch {}
    log({ outcome: 'phone_revoked' });
  }

  async function setup(request) {
    if (cfg) await revokeCurrent();
    if (stopped || pairing !== request) throw new Error('Phone setup cancelled');
    const chan = b64u(randomBytes(18));
    const token = b64u(randomBytes(24));
    const k = b64u(randomBytes(32));
    await call('/v2/chan/create', { chan, token_hash: sha(token).toString('hex') });
    if (stopped || pairing !== request) {
      try { await call('/v2/chan/delete', { chan }); } catch {}
      throw new Error('Phone setup cancelled');
    }
    loadFailed = false;
    cfg = { chan, token, k, after: 0, pushed: {}, nonces: {}, cred: null };
    save();
    ensureWs();
    return relay.replace(/\/$/, '') + '/approve#c=' + chan + '&t=' + token + '&k=' + k;
  }

  const timer = setInterval(() => tick(true), every);
  timer.unref?.();
  if (cfg) ensureWs();

  return {
    state: () => (cfg ? { enrolled: !!cfg.cred } : null),
    wsState: () => ({ ws_connected: wsConnected, chan: cfg?.chan || null }),
    pushEvent,
    enroll() {
      if (pairing) return pairing.promise;
      const request = {};
      pairing = request;
      request.promise = setup(request).finally(() => {
        if (pairing === request) pairing = null;
      });
      return request.promise;
    },
    revoke() {
      pairing = null;
      return revokeCurrent();
    },
    tick,
    stop: () => {
      stopped = true;
      clearInterval(timer);
      closeWs();
    },
  };
}
