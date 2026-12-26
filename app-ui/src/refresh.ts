// SSE events invalidate a whole snapshot. Each resource schedules its own
// read, so a slow task query never blocks chat or status.
export function createRefresher<T>(options: {
  load: (signal: AbortSignal) => Promise<T | undefined>;
  apply: (value: T) => void;
  onFail?: () => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  let previous: AbortController | undefined;
  let dirty = false;
  let closed = false;

  function invalidate() {
    if (closed) return;
    dirty = true;
    // Never reset the window on further events. If a snapshot is already
    // loading, it normally schedules the follow-up as soon as it finishes.
    // With two reads outstanding, wait for either progress or the next poll.
    if (timer !== undefined || (active && previous)) return;
    timer = setTimeout(() => void read(), active ? 15000 : 4);
  }

  function cancel() {
    active?.abort();
    previous?.abort();
    active = previous = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  async function read(manual = false) {
    if (closed) return;
    const retryOnFailure = dirty;
    dirty = false;
    clearTimeout(timer);
    timer = undefined;
    if (manual) cancel();
    // Let slow queries cross a poll boundary. Retire the oldest first so
    // a hung initial request cannot starve every later response.
    if (active) {
      previous?.abort();
      previous = active;
    }
    const request = new AbortController();
    active = request;
    const value = await options.load(request.signal).catch(() => undefined);
    if (request.signal.aborted) return;
    if (request === previous) {
      previous = undefined;
      if (value !== undefined) options.apply(value);
      return;
    }
    active = undefined;
    if (value !== undefined) {
      previous?.abort();
      previous = undefined;
      options.apply(value);
    } else {
      options.onFail?.();
    }
    if (dirty) {
      clearTimeout(timer);
      timer = undefined;
      invalidate();
    } else if (value === undefined && retryOnFailure) {
      // Retry a dropped event read once, without waiting for the 45s poll.
      timer = setTimeout(() => void read(), 300);
    }
  }

  return {
    run: () => read(true),
    poll: () => read(),
    invalidate,
    open: () => { closed = false; },
    close() {
      closed = true;
      dirty = false;
      cancel();
    },
  };
}
