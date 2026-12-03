// NOTE: Client-side probe helper, NOT server code. Timers are intentional (proactive rollover).
//
// Keeps one logical connection alive across a proxy that cuts every WebSocket after ~300s:
// before `rolloverMs` elapses on the current socket (counted from its `ready` message, i.e. from
// promote, not from the TCP open), open a replacement, wait until it is ready, switch sends to
// it, then close the old one with 1000. If the current socket dies first (e.g. 1006), reconnect
// with exponential backoff until `reconnectBudgetMs` is spent. send() only writes to an OPEN
// current socket; before the first `ready` the caller must not treat the connection as
// established (see isReady callback).

import WebSocket, { type RawData } from 'ws';

const RECONNECT_INITIAL_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 5000;
/** Must stay below the server's detachGraceMs (30s) so we give up before the session is gone. */
const DEFAULT_RECONNECT_BUDGET_MS = 25_000;
const CONNECT_TIMEOUT_MS = 10_000;

export interface RollingSocketOptions {
  url: string;
  headers: Record<string, string>;
  /**
   * Replace the socket this long after it became ready (promote). Must be < the proxy's
   * per-connection cut minus the time the socket spent connecting before `ready`.
   */
  rolloverMs: number;
  /** Called on every new socket right after it opens (e.g. send init). */
  onSocketOpen?: (ws: WebSocket, info: { index: number; reason: 'initial' | 'rollover' | 'reconnect' }) => void;
  /** True when a message means the socket can carry traffic. */
  isReady: (msg: Record<string, unknown>) => boolean;
  onReady?: (info: { index: number; reason: 'initial' | 'rollover' | 'reconnect' }) => void;
  onMessage?: (msg: Record<string, unknown>, from: number) => void;
  onLog?: (event: string, data: Record<string, unknown>) => void;
  /** Give up when no socket became ready within this total time after the connection was lost. */
  reconnectBudgetMs?: number;
  /** Close code passed to onFinalClose. */
  onFinalClose?: (info: { code: number; reason: string; index: number }) => void;
}

export interface SocketCloseRecord {
  index: number;
  code: number;
  reason: string;
  elapsed_ms: number;
  expected: boolean;
}

export class RollingSocket {
  private readonly opts: RollingSocketOptions;
  private current: { ws: WebSocket; index: number } | null = null;
  private pendingNext: { ws: WebSocket; index: number } | null = null;
  private rolloverTimer: ReturnType<typeof setTimeout> | null = null;
  private nextIndex = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempts = 0;
  private outageStartedAt: number | null = null;
  private closing = false;
  private finalReported = false;
  private readonly openedAt = new Map<number, number>();
  readonly closes: SocketCloseRecord[] = [];
  /** Proactive replacement sockets opened before the proxy cut. */
  rollovers = 0;
  /** Replacement sockets opened because the current one died unexpectedly. */
  reconnects = 0;
  unexpectedCloses = 0;

  constructor(opts: RollingSocketOptions) {
    this.opts = opts;
  }

  start(): void {
    this.open('initial');
  }

  isReady(): boolean {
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
    const open = [this.current, this.pendingNext].filter(
      (s): s is { ws: WebSocket; index: number } => s !== null,
    );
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

  private open(reason: 'initial' | 'rollover' | 'reconnect'): void {
    if (this.closing) return;
    const index = this.nextIndex++;
    const ws = new WebSocket(this.opts.url, { headers: this.opts.headers });
    const entry = { ws, index };
    if (reason === 'initial') this.current = entry;
    else this.pendingNext = entry;
    let ready = false;
    // A SYN that never gets answered would otherwise stall the retry loop indefinitely.
    const connectTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.CONNECTING) return;
      this.log('socket_connect_timeout', { index, reason });
      ws.terminate();
    }, CONNECT_TIMEOUT_MS);

    ws.on('open', () => {
      clearTimeout(connectTimer);
      if (this.closing) {
        ws.close(1000, 'closing');
        return;
      }
      this.openedAt.set(index, Date.now());
      this.log('socket_open', { index, reason });
      this.opts.onSocketOpen?.(ws, { index, reason });
    });

    ws.on('message', (data: RawData) => {
      if (this.closing && !this.current) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!ready && this.opts.isReady(msg)) {
        ready = true;
        this.retryAttempts = 0;
        this.outageStartedAt = null;
        this.promote(entry, reason);
      }
      this.opts.onMessage?.(msg, index);
    });

    ws.on('close', (code, reasonBuf) => {
      clearTimeout(connectTimer);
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
        if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
        this.rolloverTimer = setTimeout(() => {
          this.rolloverTimer = null;
          if (this.closing || this.pendingNext) return;
          this.rollovers += 1;
          this.open('rollover');
        }, 2000);
        return;
      }
      this.unexpectedCloses += 1;
      if (wasCurrent) {
        this.current = null;
        if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
        this.rolloverTimer = null;
        // A rollover socket may already be on its way; otherwise reconnect now.
        if (!this.pendingNext) this.retry();
      } else if (wasPending) {
        this.retry();
      }
    });

    ws.on('error', (err) => {
      this.log('socket_error', { index, error_name: err.name, error_message: err.message });
    });
  }

  private retry(): void {
    if (this.closing || this.retryTimer) return;
    const now = Date.now();
    this.outageStartedAt ??= now;
    const spentMs = now - this.outageStartedAt;
    if (spentMs >= (this.opts.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS)) {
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

  private promote(entry: { ws: WebSocket; index: number }, reason: 'initial' | 'rollover' | 'reconnect'): void {
    const old = this.current;
    this.current = entry;
    if (this.pendingNext?.index === entry.index) this.pendingNext = null;
    if (old && old.index !== entry.index && old.ws.readyState === WebSocket.OPEN) {
      old.ws.close(1000, 'rollover');
    }
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    this.rolloverTimer = setTimeout(() => {
      this.rolloverTimer = null;
      if (this.closing || this.pendingNext) return;
      this.rollovers += 1;
      this.open('rollover');
    }, this.opts.rolloverMs);
    this.log('socket_promoted', { index: entry.index, reason });
    this.opts.onReady?.({ index: entry.index, reason });
  }
}
