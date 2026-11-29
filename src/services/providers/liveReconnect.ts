/**
 * Pure rules for Live reconnects (no DOM, no sockets; shared by the browser provider and the server relay):
 * which failures mean the server refused the setup (only then the resume handle is dropped, CL-05) and when to
 * reconnect after a GoAway (CL-06).
 */

/** WebSocket close codes a server uses to refuse a malformed / unacceptable setup (protocol error, bad data, policy). */
const SETUP_REJECT_CLOSE_CODES = new Set([1002, 1003, 1007, 1008]);
const SETUP_REJECT_REASON = /invalid|resum|handle|expired|unsupported|not supported|bad request|argument|permission|not found/i;
const TRANSIENT_REASON = /timeout|timed out|econn|enotfound|network|fetch failed|offline|unavailable|abort|temporar/i;

/**
 * True when a connect failure before setupComplete means the server REFUSED the setup (an expired or invalid resume
 * handle, a bad config). A timeout, an offline phone, a failed token request or a plain dropped socket (1006) is
 * NOT a refusal: the handle is still good and the next round should try it again (CL-05).
 */
export function isSetupRejection(info: { code?: number | null; reason?: string | null }): boolean {
  const reason = String(info.reason ?? "");
  if (reason && TRANSIENT_REASON.test(reason)) return false;
  if (typeof info.code === "number" && SETUP_REJECT_CLOSE_CODES.has(info.code)) return true;
  return reason !== "" && SETUP_REJECT_REASON.test(reason);
}

/** Margin kept before the server's deadline so the new connection is up before the old one is cut (CL-06). */
export const GO_AWAY_MARGIN_MS = 2000;

/**
 * Milliseconds left in a GoAway message. The API sends a Duration ("50s", "1.5s"); the older relay forwarded it as
 * `timeLimit`. Accepts a string, a number of seconds or `{ seconds, nanos }`. Null when it cannot be read.
 */
export function parseGoAwayTimeLeftMs(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 1000) : null;
  if (typeof raw === "string") {
    const m = /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/.exec(raw);
    return m ? Math.round(Number(m[1]) * 1000) : null;
  }
  if (raw && typeof raw === "object") {
    const o = raw as { seconds?: unknown; nanos?: unknown };
    const s = Number(o.seconds ?? 0);
    const n = Number(o.nanos ?? 0);
    if (Number.isFinite(s) && Number.isFinite(n) && s >= 0) return Math.round(s * 1000 + n / 1e6);
  }
  return null;
}

export interface GoAwayReconnectInput {
  nowMs: number;
  /** When the GoAway arrived. */
  goAwayAtMs: number;
  /** Time the server gave us, from `parseGoAwayTimeLeftMs`; null = unknown (reconnect at once, as before). */
  timeLeftMs: number | null;
  /** The tutor finished a turn since the GoAway. */
  turnComplete: boolean;
}

/**
 * CL-06: reconnect at the earlier of (the tutor's turn ending) and (timeLeft - 2 s), so a sentence is not cut in
 * the middle. `waitMs` is how long to keep waiting for a turn end when `reconnectNow` is false.
 */
export function decideGoAwayReconnect(a: GoAwayReconnectInput): { reconnectNow: boolean; waitMs: number } {
  if (a.turnComplete || a.timeLeftMs === null) return { reconnectNow: true, waitMs: 0 };
  const deadline = a.goAwayAtMs + Math.max(0, a.timeLeftMs - GO_AWAY_MARGIN_MS);
  const waitMs = deadline - a.nowMs;
  return waitMs <= 0 ? { reconnectNow: true, waitMs: 0 } : { reconnectNow: false, waitMs };
}

/** Reconnect rounds that failed before the call offers 「끝내고 복기」 (CL-13). */
export const RECONNECT_END_OFFER_ROUNDS = 2;
