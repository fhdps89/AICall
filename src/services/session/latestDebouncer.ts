/**
 * Debounced "write the latest value" queue (CL-07). The live transcript used to be written to Firestore as a whole
 * array on every transcript piece, so a call sent a growing array hundreds of times. Now only the latest value is kept
 * and written `delayMs` after the last change. `maxWaitMs` bounds how long continuous chatter can keep pushing the
 * write back, so `lastTranscriptAt` (the app's "call was cut off" check uses a 2-minute gap) stays fresh.
 * `flush()` writes right away (turn end, leaving the call); `cancel()` drops what is pending (the final write covers it).
 */
export interface LatestDebouncerOpts {
  delayMs: number;
  maxWaitMs: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface LatestDebouncer<T> {
  push(value: T): void;
  /** Writes the pending value now; resolves when the write is done (nothing pending: resolves at once). */
  flush(): Promise<void>;
  cancel(): void;
  hasPending(): boolean;
}

export function createLatestDebouncer<T>(
  write: (value: T) => Promise<unknown> | unknown,
  opts: LatestDebouncerOpts
): LatestDebouncer<T> {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let latest: T | undefined;
  let pending = false;
  let firstAt = 0;
  let timer: unknown = null;

  const clear = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const run = async (): Promise<void> => {
    clear();
    if (!pending) return;
    const value = latest as T;
    pending = false;
    latest = undefined;
    try {
      await write(value);
    } catch {
      /* the caller's write handles its own errors; a failed write must not break the queue */
    }
  };

  return {
    push(value) {
      latest = value;
      if (!pending) {
        pending = true;
        firstAt = now();
      }
      clear();
      const wait = Math.max(0, Math.min(opts.delayMs, firstAt + opts.maxWaitMs - now()));
      timer = setTimer(() => {
        void run();
      }, wait);
    },
    flush: run,
    cancel() {
      clear();
      pending = false;
      latest = undefined;
    },
    hasPending: () => pending,
  };
}
