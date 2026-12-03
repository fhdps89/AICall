// NOTE: Client-side probe helper, NOT server code. Timers are intentional (proactive rollover).
//
// Keeps one logical connection alive across a proxy that cuts every WebSocket after ~300s:
// before `rolloverMs` elapses on the current socket, open a replacement, wait until it is ready,
// switch sends to it, then close the old one with 1000. If the current socket dies first
// (e.g. 1006), reconnect immediately. Send never targets a socket that is not ready.

import WebSocket, { type RawData } from 'ws';

export interface RollingSocketOptions {
  url: string;
  headers: Record<string, string>;
  /** Replace the socket this long after it opened (must be < the proxy's per-connection cut). */
  rolloverMs: number;
  /** Called on every new socket right after it opens (e.g. send init). */
  onSocketOpen?: (ws: WebSocket, info: { index: number; reason: 'initial' | 'rollover' | 'reconnect' }) => void;
  /** True when a message means the socket can carry traffic. */
  isReady: (msg: Record<string, unknown>) => boolean;
  onReady?: (info: { index: number; reason: 'initial' | 'rollover' | 'reconnect' }) => void;
  onMessage?: (msg: Record<string, unknown>, from: number) => void;
  onLog?: (event: string, data: Record<string, unknown>) => void;
  /** Give up after this many failed reconnect attempts in a row. */
  maxConsecutiveFailures?: number;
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
  private consecutiveFailures = 0;
  private closing = false;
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
    for (const s of [this.current, this.pendingNext]) {
      if (s && s.ws.readyState === WebSocket.OPEN) s.ws.close(1000, reason);
    }
  }

  private log(event: string, data: Record<string, unknown> = {}): void {
    this.opts.onLog?.(event, data);
  }

  private open(reason: 'initial' | 'rollover' | 'reconnect'): void {
    if (this.closing) return;
    const index = this.nextIndex++;
    const ws = new WebSocket(this.opts.url, { headers: this.opts.headers });
    const entry = { ws, index };
    if (reason === 'initial') this.current = entry;
    else this.pendingNext = entry;
    let ready = false;

    ws.on('open', () => {
      this.openedAt.set(index, Date.now());
      this.log('socket_open', { index, reason });
      this.opts.onSocketOpen?.(ws, { index, reason });
    });

    ws.on('message', (data: RawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!ready && this.opts.isReady(msg)) {
        ready = true;
        this.consecutiveFailures = 0;
        this.promote(entry, reason);
      }
      this.opts.onMessage?.(msg, index);
    });

    ws.on('close', (code, reasonBuf) => {
      const reasonText = reasonBuf.toString('utf8');
      const elapsed = Date.now() - (this.openedAt.get(index) ?? Date.now());
      const expected = this.closing || (this.current?.index !== index && ready);
      this.closes.push({ index, code, reason: reasonText, elapsed_ms: elapsed, expected });
      this.log('socket_closed', { index, code, reason: reasonText, elapsed_ms: elapsed, expected });
      if (this.closing) {
        if (this.current?.index === index) {
          this.opts.onFinalClose?.({ code, reason: reasonText, index });
        }
        return;
      }
      if (expected) return; // superseded by rollover
      this.unexpectedCloses += 1;
      const wasCurrent = this.current?.index === index;
      const wasPending = this.pendingNext?.index === index;
      if (wasPending) this.pendingNext = null;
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
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures > (this.opts.maxConsecutiveFailures ?? 5)) {
      this.log('reconnect_gave_up', { failures: this.consecutiveFailures });
      this.opts.onFinalClose?.({ code: 1006, reason: 'reconnect_gave_up', index: -1 });
      return;
    }
    this.reconnects += 1;
    this.open('reconnect');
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
