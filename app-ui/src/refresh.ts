// Each event invalidates a complete snapshot. Give an ordinary request a
// chance to finish before starting another, even when many events arrive.
const STANDBY_MS = 400;
const QUIET_MS = 1200;
const MAX_ATTEMPTS = 4;
const READ_LIMIT = 3;

// Count only event reads in this window. Chat and status share the same
// HTTP/1 connection pool with the live stream, polls and user actions.
const eventReads = new Set<AbortController>();
const waiting = new Set<() => void>();
const STANDBY_BUDGET = 4;

function release(request: AbortController) {
  if (eventReads.delete(request) && eventReads.size < STANDBY_BUDGET) {
    for (const resume of waiting) resume();
  }
}

export function createRefresher<T>(options: {
  load: (signal: AbortSignal, onRateLimit: () => void) => Promise<T | undefined>;
  apply: (value: T) => void;
  onFail?: () => void;
  preserveSlowReads?: boolean;
}) {
  const pending = new Map<number, AbortController>();
  let deferred: (() => void) | undefined;
  let sequence = 0;
  let batchStart = 0;
  let applied = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = 0;
  let attempts = 0;
  let closed = false;
  let rateLimited = 0;

  function standbyDelay() {
    // Give a useful second read more time before pressure could evict it.
    return attempts === MAX_ATTEMPTS - 1 || (attempts >= 2 && eventReads.size >= READ_LIMIT)
      ? QUIET_MS : STANDBY_MS;
  }

  function cancelTimer() {
    if (deferred) waiting.delete(deferred);
    deferred = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  function schedule(delay: number, remaining = 0) {
    cancelTimer();
    timer = setTimeout(() => void run(true, remaining), delay);
  }

  function invalidate() {
    if (closed || pending.has(rateLimited)) return;
    ++dirty;
    // Reserve the last attempt for a quiet channel after a sustained outage.
    if (attempts >= MAX_ATTEMPTS) return;
    if (attempts === MAX_ATTEMPTS - 1) schedule(QUIET_MS);
    else if (timer === undefined) schedule(pending.size ? standbyDelay() : 4);
  }

  function retire(id: number) {
    const request = pending.get(id)!;
    pending.delete(id);
    release(request);
    request.abort();
  }

  function startEventRead(remaining: number) {
    if (attempts >= MAX_ATTEMPTS) return false;
    const ours = [...pending].filter(([, request]) => eventReads.has(request));
    // Protect each original, every explicit refresh and slow task queries.
    const replaceable = ours.length >= 2 && !options.preserveSlowReads;
    // Leave room for a user action. Only a redundant standby can wait on
    // another channel. A fresh event replaces this deferred callback.
    if (remaining && !dirty && !replaceable && eventReads.size >= STANDBY_BUDGET) {
      deferred = () => schedule(4, remaining);
      waiting.add(deferred);
      return false;
    }
    if (pending.size >= READ_LIMIT || (replaceable && eventReads.size >= READ_LIMIT)) {
      if (!replaceable) return false;
      retire(ours[ours.length - 1][0]);
    }
    attempts++;
    return true;
  }

  async function run(fromEvent = false, remaining = 0) {
    if (closed) return;
    cancelTimer();
    if (fromEvent && !startEventRead(remaining)) return;

    const dirtyAtStart = dirty > 0;
    const signals = remaining + dirty;
    dirty = 0;
    const id = ++sequence;
    // A standby with no fresh events belongs to the preceding batch.
    // A manual read, retry or new invalidation starts its own.
    if (!remaining || dirtyAtStart) batchStart = id;
    const request = new AbortController();
    pending.set(id, request);
    if (fromEvent) {
      eventReads.add(request);
      // If a coalesced read itself stalls, a later signal in that batch
      // can still get through. A completed read cancels this timer.
      if (!options.preserveSlowReads && signals > 1 && attempts < MAX_ATTEMPTS) {
        schedule(standbyDelay(), signals - 1);
      }
    }

    // The daemon forwards a task relay's 429 status before its body.
    // Stop automatic retries immediately, even if reading that body stalls.
    const value = await options.load(request.signal, () => {
      if (id !== sequence || !pending.has(id)) return;
      rateLimited = id;
      dirty = 0;
      cancelTimer();
    }).catch(() => undefined);
    if (!pending.delete(id)) return; // Superseded or unmounted.
    release(request);
    // Even the first reply can stop further standbys for its batch.
    // Leave a newer batch's timer alone if this reply predates its events.
    if (id >= batchStart && !dirty) cancelTimer();
    if (fromEvent || value !== undefined) attempts = 0;

    if (id === rateLimited) return;
    if (value !== undefined) {
      for (const older of pending.keys()) {
        if (older > id) break;
        retire(older);
      }
      applied = id;
      options.apply(value);
    } else if (id === sequence && applied < batchStart) {
      options.onFail?.();
      if (dirtyAtStart && !dirty) {
        if (attempts >= MAX_ATTEMPTS || pending.size >= READ_LIMIT) dirty = 1;
        else schedule(300);
        return;
      }
    }
    if (dirty) schedule(4);
  }

  const immediate = () => run();
  return {
    run: immediate,
    poll: immediate,
    invalidate,
    open: () => { closed = false; },
    close() {
      closed = true;
      attempts = dirty = 0;
      cancelTimer();
      for (const id of pending.keys()) retire(id);
    },
  };
}
