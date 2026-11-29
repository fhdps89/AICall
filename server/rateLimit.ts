import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/** Single config place for per-user Gemini cost limits (in-memory, reset on restart). */
export const RATE_LIMITS = {
  PER_MINUTE: 60, // Gemini-cost /api requests per user per rolling minute
  DAILY_GEMINI_CALLS: 1500, // Gemini-cost /api requests per user per day (KST)
  DAILY_LIVE_SESSIONS: 60, // Live WebSocket session starts per user per day (KST)
  CLUSTER_PER_MINUTE: 10, // Mistake clustering requests per user per rolling minute (separate bucket)
  FEED_PER_MINUTE_PER_IP: 30, // Public /feed/* requests per client IP per rolling minute (DL-05)
  LIVE_SESSION_DEDUPE_MS: 60_000, // Same Live attempt (token, then proxy fallback) is charged once within this window (CL-08)
  FEED_MISS_TTL_MS: 3 * 60_000, // Unknown feed secrets answer 404 from memory for this long (DL-05)
} as const;

const minuteHits = new Map<string, number[]>();
const clusterMinuteHits = new Map<string, number[]>();
const daily = new Map<string, { day: string; calls: number; live: number }>();

function kstDay(now = Date.now()): string {
  return new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
}
function dayBucket(uid: string) {
  const day = kstDay();
  let b = daily.get(uid);
  if (!b || b.day !== day) {
    b = { day, calls: 0, live: 0 };
    daily.set(uid, b);
  }
  return b;
}

/** `/api/gemini/tts` text cap (CL-20): previews and review phrases are short, and TTS is billed by length. */
export const TTS_MAX_TEXT_CHARS = 500;
export function isTtsTextTooLong(text: string): boolean {
  return text.length > TTS_MAX_TEXT_CHARS;
}

export type LimitResult = { ok: true } | { ok: false; error: string; retryAfterSec: number };

export function checkGeminiCall(uid: string, now = Date.now()): LimitResult {
  const hits = (minuteHits.get(uid) || []).filter((t) => now - t < 60_000);
  if (hits.length >= RATE_LIMITS.PER_MINUTE) {
    minuteHits.set(uid, hits);
    return { ok: false, error: '요청이 너무 많아요. 1분 뒤에 다시 시도해 주세요.', retryAfterSec: Math.ceil((60_000 - (now - hits[0])) / 1000) };
  }
  const b = dayBucket(uid);
  if (b.calls >= RATE_LIMITS.DAILY_GEMINI_CALLS) {
    return { ok: false, error: '오늘 사용 한도를 다 썼어요. 내일 다시 이용해 주세요.', retryAfterSec: 3600 };
  }
  hits.push(now);
  minuteHits.set(uid, hits);
  b.calls += 1;
  return { ok: true };
}

/** uid -> sessionId -> time it was charged. Pruned on every call so it stays as small as the live window. */
const liveCharged = new Map<string, Map<string, number>>();

/**
 * Counts one Live session start. `/api/gemini/token` and the proxy WebSocket right after it are the same attempt:
 * when both pass the same `sessionId`, the second one inside LIVE_SESSION_DEDUPE_MS is not charged again (CL-08).
 * Without a sessionId (older clients, the cascade PoC socket) every call is charged as before.
 */
export function checkLiveSessionStart(uid: string, sessionId?: string, now = Date.now()): LimitResult {
  const sid = typeof sessionId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ? sessionId : '';
  let seen = liveCharged.get(uid);
  if (seen) {
    for (const [k, t] of seen) if (now - t >= RATE_LIMITS.LIVE_SESSION_DEDUPE_MS || now < t) seen.delete(k);
    if (seen.size === 0) {
      liveCharged.delete(uid);
      seen = undefined;
    }
  }
  if (sid && seen?.has(sid)) return { ok: true };
  const b = dayBucket(uid);
  if (b.live >= RATE_LIMITS.DAILY_LIVE_SESSIONS) {
    return { ok: false, error: '오늘 통화 횟수 한도를 다 썼어요. 내일 다시 걸어 주세요.', retryAfterSec: 3600 };
  }
  b.live += 1;
  if (sid) {
    if (!seen) {
      seen = new Map();
      liveCharged.set(uid, seen);
    }
    seen.set(sid, now);
  }
  return { ok: true };
}

/** Express middleware; must run after requireAuth (uses res.locals.user.uid). */
export function geminiLimit(req: Request, res: Response, next: NextFunction): void {
  const uid = res.locals.user?.uid;
  if (!uid) {
    res.status(401).json({ ok: false, error: '로그인이 필요합니다.' });
    return;
  }
  const r = checkGeminiCall(uid);
  if (!r.ok) {
    res.setHeader('Retry-After', String(r.retryAfterSec));
    res.status(429).json({ ok: false, error: r.error, code: 'rate_limited' });
    return;
  }
  next();
}

export function checkClusterCall(uid: string, now = Date.now()): LimitResult {
  const hits = (clusterMinuteHits.get(uid) || []).filter((t) => now - t < 60_000);
  if (hits.length >= RATE_LIMITS.CLUSTER_PER_MINUTE) {
    clusterMinuteHits.set(uid, hits);
    return {
      ok: false,
      error: '요청이 너무 많아요. 1분 뒤에 다시 시도해 주세요.',
      retryAfterSec: Math.ceil((60_000 - (now - hits[0])) / 1000),
    };
  }
  hits.push(now);
  clusterMinuteHits.set(uid, hits);
  return { ok: true };
}

/** Dedicated limiter for mistake clustering; does not consume Gemini daily/minute quota. */
export function clusterLimit(req: Request, res: Response, next: NextFunction): void {
  const uid = res.locals.user?.uid;
  if (!uid) {
    res.status(401).json({ ok: false, error: '로그인이 필요합니다.' });
    return;
  }
  const r = checkClusterCall(uid);
  if (!r.ok) {
    res.setHeader('Retry-After', String(r.retryAfterSec));
    res.status(429).json({ ok: false, error: r.error, code: 'rate_limited' });
    return;
  }
  next();
}

// ---- Public /feed/* routes (DL-05): no login, only the secret in the path. ----

const feedIpHits = new Map<string, number[]>();
const FEED_IP_MAP_MAX = 5000;

/** One shared per-IP bucket for every /feed/* route (today, diag, audio, delivered). */
export function checkFeedIp(ip: string, now = Date.now()): LimitResult {
  const key = ip || 'unknown';
  const hits = (feedIpHits.get(key) || []).filter((t) => now - t < 60_000);
  if (hits.length >= RATE_LIMITS.FEED_PER_MINUTE_PER_IP) {
    feedIpHits.set(key, hits);
    return { ok: false, error: 'Too many requests', retryAfterSec: Math.max(1, Math.ceil((60_000 - (now - hits[0])) / 1000)) };
  }
  hits.push(now);
  if (!feedIpHits.has(key) && feedIpHits.size >= FEED_IP_MAP_MAX) {
    for (const [k, v] of feedIpHits) {
      if (!v.some((t) => now - t < 60_000)) feedIpHits.delete(k);
    }
    if (feedIpHits.size >= FEED_IP_MAP_MAX) feedIpHits.delete(feedIpHits.keys().next().value as string);
  }
  feedIpHits.set(key, hits);
  return { ok: true };
}

/** Express middleware for /feed/*; the client IP comes from req.ip (`trust proxy` is set in server.ts). */
export function feedIpLimit(req: Request, res: Response, next: NextFunction): void {
  const r = checkFeedIp(req.ip || req.socket?.remoteAddress || '');
  if (!r.ok) {
    res.setHeader('Retry-After', String(r.retryAfterSec));
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
    return;
  }
  next();
}

export interface FeedMissCache {
  has(secret: string, now?: number): boolean;
  add(secret: string, now?: number): void;
  delete(secret: string): void;
  clear(): void;
  size(): number;
}

/**
 * "No such feed secret" answers, remembered by SHA-256 of the secret (the secret itself is never stored) for
 * FEED_MISS_TTL_MS, so a guessing loop does not turn into one Firestore GET per request. Only definite misses
 * are added; a Firestore failure (503) is not. A secret that is synced afterwards is removed with `delete`.
 */
export function createFeedMissCache(ttlMs: number = RATE_LIMITS.FEED_MISS_TTL_MS, max = 2000): FeedMissCache {
  const m = new Map<string, number>();
  const h = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');
  return {
    has(secret, now = Date.now()) {
      const k = h(secret);
      const t = m.get(k);
      if (t === undefined) return false;
      if (now - t >= ttlMs || now < t) {
        m.delete(k);
        return false;
      }
      return true;
    },
    add(secret, now = Date.now()) {
      const k = h(secret);
      m.delete(k);
      while (m.size >= max) {
        const oldest = m.keys().next().value;
        if (oldest === undefined) break;
        m.delete(oldest);
      }
      m.set(k, now);
    },
    delete(secret) {
      m.delete(h(secret));
    },
    clear() {
      m.clear();
    },
    size: () => m.size,
  };
}

export const feedMissCache = createFeedMissCache();
