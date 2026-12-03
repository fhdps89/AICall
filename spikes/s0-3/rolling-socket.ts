// NOTE: Client-side probe helper, NOT server code. Timers are intentional (proactive rollover).
//
// Keeps one logical connection alive across a proxy that cuts every WebSocket after ~300s:
// before `rolloverMs` elapses on the current socket (counted from its `ready` message, i.e. from
// promote, not from the TCP open), open a replacement, wait until it is ready, switch sends to
// it, then close the old one with 1000. If the current socket dies first (e.g. 1006), reconnect
// with exponential backoff until `reconnectBudgetMs`, counted from the moment the current socket
// was lost, is spent. Every connection attempt (open and `ready` included) has its own deadline
// of `connectTimeoutMs`, capped by the budget that is left. send() only writes to an OPEN
// current socket; before the first `ready` the caller must not treat the connection as
// established (see the isReady callback).

import WebSocket, { type RawData } from 'ws';

const RECONNECT_INITIAL_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 5000;
/** Must stay below the server's detachGraceMs (30s) so we give up before the session is gone. */
const DEFAULT_RECONNECT_BUDGET_MS = 25_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const ROLLOVER_RETRY_DELAY_MS = 2000;

type AttachReason = 'initial' | 'rollover' | 'reconnect';

export interface RollingSocketOptions {
  url: string;
  headers: Record<string, string>;
  /**
   * Replace the socket this long after it became ready (promote). Must be < the proxy's
   * per-connection cut minus the time the socket spent connecting before `ready`.
   */
  rolloverMs: number;
  /** Called on every new socket right after it opens (e.g. send init). */
  onSocketOpen?: (ws: WebSocket, info: { index: number; reason: AttachReason }) => void;
  /** True when a message means the socket can carry traffic. */
  isReady: (msg: Record<string, unknown>) => boolean;
  onReady?: (info: { index: number; reason: AttachReason }) => void;
  onMessage?: (msg: Record<string, unknown>, from: number) => void;
  onLog?: (event: string, data: Record<string, unknown>) => void;
  /** Give up when no socket became ready within this total time after the connection was lost. */
  reconnectBudgetMs?: number;
  /**
   * Deadline for one connection attempt, from `new WebSocket` until `ready` arrives. A socket
   * that is still not ready then (stuck handshake, or open but silent) is terminated.
   */
  connectTimeoutMs?: number;
  /**
   * Called at most once when the logical connection is over: stop() finished closing the current
   * socket (that socket's close code), stop() ran during a gap with no socket (1000), or the
   * reconnect budget was spent (1006 `reconnect_gave_up`, index -1).
   */
  onFinalClose?: (info: { code: number; reason: string; index: number }) => void;
}

export interface SocketCloseRecord {
  index: number;
  code: number;
  reason: string;
  elapsed_ms: number;
  expected: boolean;
}

interface SocketEntry {
  ws: WebSocket;
  index: number;
  reason: AttachReason;
  startedAt: number;
  attemptTimer: ReturnType<typeof setTimeout> | null;
}

export class RollingSocket {
  private readonly opts: RollingSocketOptions;
  private readonly connectTimeoutMs: number;
  private readonly reconnectBudgetMs: number;
  private current: SocketEntry | null = null;
  private pendingNext: SocketEntry | null = null;
  private rolloverTimer: ReturnType<typeof setTimeout> | null = null;
  private nextIndex = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempts = 0;
  private outageStartedAt: number | null = null;
  private closing = false;
  private finalReported = false;
  private readonly openedAt = new Map<number, number>();
  readonly closes: SocketCloseRecord[] = [];
  /** Attempts (not successes) to open a proactive replacement socket before the proxy cut. */
  rollovers = 0;
  /** Attempts (not successes) to open a replacement because the current socket died unexpectedly. */
  reconnects = 0;
  unexpectedCloses = 0;

  constructor(opts: RollingSocketOptions) {
    this.opts = opts;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.reconnectBudgetMs = opts.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
  }

  start(): void {
    this.open('initial');
  }

  /** True when a current socket exists and its WebSocket is OPEN (says nothing about `ready`). */
  isOpen(): boolean {
    return this.current !== null && this.current.ws.readyState === WebSocket.OPEN;
  }

  send(data: string | Buffer): boolean {
    if (!this.current || this.current.ws.readyState !== WebSocket.OPEN) return false;
    this.current.ws.send(data);
    return true;
  }

  /** Graceful stop: close every socket with 1000 without triggering reconnect. */
  stop(reason = 'client_done'): void {
    this.closing = true;
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    this.rolloverTimer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const open = [this.current, this.pendingNext].filter((s): s is SocketEntry => s !== null);
    if (!this.current || this.current.ws.readyState !== WebSocket.OPEN) {
      // Nothing to wait for (gap between sockets): report the end right away.
      for (const s of open) s.ws.terminate();
      this.reportFinal({ code: 1000, reason, index: this.current?.index ?? -1 });
      return;
    }
    for (const s of open) {
      if (s.ws.readyState === WebSocket.OPEN) s.ws.close(1000, reason);
      else if (s.ws.readyState === WebSocket.CONNECTING) s.ws.terminate();
    }
  }

  private log(event: string, data: Record<string, unknown> = {}): void {
    this.opts.onLog?.(event, data);
  }

  /** onFinalClose fires at most once, whichever of stop()/close/give-up gets there first. */
  private reportFinal(info: { code: number; reason: string; index: number }): void {
    if (this.finalReported) return;
    this.finalReported = true;
    this.opts.onFinalClose?.(info);
  }

  private open(reason: AttachReason): void {
    if (this.closing) return;
    const index = this.nextIndex++;
    const ws = new WebSocket(this.opts.url, { headers: this.opts.headers });
    const entry: SocketEntry = { ws, index, reason, startedAt: Date.now(), attemptTimer: null };
    if (reason === 'initial') {
      this.current = entry;
      // Nothing was ever ready: the first connection is under the same budget as a reconnect.
      this.outageStartedAt ??= entry.startedAt;
    } else {
      this.pendingNext = entry;
    }
    let ready = false;
    // What the server is told: a rollover socket that connects after the current one was lost is
    // really a reconnect.
    let attachReason = reason;
    this.armAttemptTimer(entry);

    ws.on('open', () => {
      if (this.closing) {
        ws.close(1000, 'closing');
        return;
      }
      if (reason === 'rollover' && this.current === null) attachReason = 'reconnect';
      this.openedAt.set(index, Date.now());
      this.log('socket_open', { index, reason: attachReason });
      this.opts.onSocketOpen?.(ws, { index, reason: attachReason });
    });

    ws.on('message', (data: RawData) => {
      // After stop() only the current socket is still being drained; nothing may be promoted.
      if (this.closing && this.current?.index !== index) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!this.closing && !ready && this.opts.isReady(msg)) {
        ready = true;
        this.clearAttemptTimer(entry);
        this.retryAttempts = 0;
        this.outageStartedAt = null;
        this.promote(entry, attachReason);
      }
      this.opts.onMessage?.(msg, index);
    });

    ws.on('close', (code, reasonBuf) => {
      this.clearAttemptTimer(entry);
      const reasonText = reasonBuf.toString('utf8');
      const elapsed = Date.now() - (this.openedAt.get(index) ?? Date.now());
      const expected = this.closing || (this.current?.index !== index && ready);
      this.closes.push({ index, code, reason: reasonText, elapsed_ms: elapsed, expected });
      this.log('socket_closed', { index, code, reason: reasonText, elapsed_ms: elapsed, expected });
      if (this.closing) {
        if (this.current?.index === index) {
          this.reportFinal({ code, reason: reasonText, index });
        }
        return;
      }
      if (expected) return; // superseded by rollover
      const wasCurrent = this.current?.index === index;
      const wasPending = this.pendingNext?.index === index;
      if (wasPending) this.pendingNext = null;
      if (wasPending && reason === 'rollover' && this.current && !wasCurrent) {
        // The proactive replacement failed but the current socket is still alive: retry the
        // rollover shortly instead of treating it as a lost connection.
        this.log('rollover_failed_retrying', { index });
        this.scheduleRollover(ROLLOVER_RETRY_DELAY_MS);
        return;
      }
      this.unexpectedCloses += 1;
      if (wasCurrent) {
        this.current = null;
        // The outage starts now, even if a rollover socket is already on its way.
        this.outageStartedAt ??= Date.now();
        if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
        this.rolloverTimer = null;
        if (this.pendingNext) this.armAttemptTimer(this.pendingNext); // now capped by the budget
        else this.retry();
      } else if (wasPending) {
        this.retry();
      }
    });

    ws.on('error', (err) => {
      this.log('socket_error', { index, error_name: err.name, error_message: err.message });
    });
  }

  /**
   * One attempt runs from `new WebSocket` until `ready`: a handshake that never completes and a
   * socket that opens but never sends `ready` both end in terminate(), which lands in the close
   * handler (retry() for initial/reconnect sockets, a delayed rollover retry for rollover
   * sockets). While an outage is on, an attempt may not outlive the reconnect budget either.
   */
  private armAttemptTimer(entry: SocketEntry): void {
    this.clearAttemptTimer(entry);
    const now = Date.now();
    let delayMs = entry.startedAt + this.connectTimeoutMs - now;
    if (this.outageStartedAt !== null) {
      delayMs = Math.min(delayMs, this.outageStartedAt + this.reconnectBudgetMs - now);
    }
    entry.attemptTimer = setTimeout(() => {
      entry.attemptTimer = null;
      this.log('socket_connect_timeout', { index: entry.index, reason: entry.reason });
      entry.ws.terminate();
    }, Math.max(1, delayMs));
  }

  private clearAttemptTimer(entry: SocketEntry): void {
    if (entry.attemptTimer) clearTimeout(entry.attemptTimer);
    entry.attemptTimer = null;
  }

  private scheduleRollover(delayMs: number): void {
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    this.rolloverTimer = setTimeout(() => {
      this.rolloverTimer = null;
      if (this.closing || this.pendingNext) return;
      this.rollovers += 1;
      this.open('rollover');
    }, delayMs);
  }

  private retry(): void {
    if (this.closing || this.retryTimer) return;
    const now = Date.now();
    this.outageStartedAt ??= now;
    const spentMs = now - this.outageStartedAt;
    if (spentMs >= this.reconnectBudgetMs) {
      this.log('reconnect_gave_up', { attempts: this.retryAttempts, spent_ms: spentMs });
      this.reportFinal({ code: 1006, reason: 'reconnect_gave_up', index: -1 });
      return;
    }
    const delayMs = Math.min(RECONNECT_INITIAL_DELAY_MS * 2 ** this.retryAttempts, RECONNECT_MAX_DELAY_MS);
    this.retryAttempts += 1;
    this.log('reconnect_scheduled', { attempt: this.retryAttempts, delay_ms: delayMs, spent_ms: spentMs });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.closing) return;
      this.reconnects += 1;
      this.open('reconnect');
    }, delayMs);
  }

  private promote(entry: SocketEntry, reason: AttachReason): void {
    const old = this.current;
    this.current = entry;
    if (this.pendingNext?.index === entry.index) this.pendingNext = null;
    if (old && old.index !== entry.index && old.ws.readyState === WebSocket.OPEN) {
      old.ws.close(1000, 'rollover');
    }
    this.scheduleRollover(this.opts.rolloverMs);
    this.log('socket_promoted', { index: entry.index, reason });
    this.opts.onReady?.({ index: entry.index, reason });
  }
}
