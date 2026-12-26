// SSE events invalidate a whole snapshot. Each resource schedules its own
// read, so a slow task query never blocks chat or status.
export function createRefresher<T>(options: {
  load: (signal: AbortSignal) => Promise<T | undefined>;
  apply: (value: T) => void;
  onFail?: () => void;
}) {
  const pending = new Map<number, AbortController>();
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let closed = false;

  function schedule(delay: number) {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), delay);
  }

  function invalidate() {
    if (closed) return;
    dirty = true;
    // Events never postpone an existing timer. A stalled read can get one
    // standby after 15 seconds, without imposing a deadline on the first.
    if (timer === undefined && pending.size < 2) schedule(pending.size ? 15000 : 4);
  }

  // Manual refreshes and the 45s fallback poll always start immediately.
  async function run() {
    if (closed) return;
    const retryOnFailure = dirty;
    dirty = false;
    clearTimeout(timer);
    timer = undefined;
    const id = ++sequence;
    const request = new AbortController();
    pending.set(id, request);
    const value = await options.load(request.signal).catch(() => undefined);
    if (!pending.delete(id)) return; // Superseded or unmounted.

    if (value !== undefined) {
      // A successful snapshot supersedes every earlier read. Starting a
      // newer request alone must never discard a valid, slow task list.
      for (const [older, controller] of pending) {
        if (older > id) break;
        pending.delete(older);
        controller.abort();
      }
      options.apply(value);
    } else if (id === sequence) {
      options.onFail?.();
      if (retryOnFailure && !dirty) {
        if (pending.size < 2) schedule(300);
        else dirty = true; // A failed poll must not add a third event read.
      }
    }
    if (dirty && pending.size < 2) schedule(4);
  }

  return {
    run,
    poll: run,
    invalidate,
    open: () => { closed = false; },
    close() {
      closed = true;
      dirty = false;
      clearTimeout(timer);
      timer = undefined;
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    },
  };
}
