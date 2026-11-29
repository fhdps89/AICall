import { zonedDateKey } from "./timeZone.ts";

export interface RecentSessionSummary {
  /** Calendar day of the call in the learner's time zone. */
  date: string;
  goalId: string;
  lessonIndex: number;
  status: string;
  /** true when the call moved the lesson forward. */
  advanced?: boolean;
}

export const COACH_RECENT_DAYS = 7;
export const COACH_RECENT_MAX = 14;

/**
 * The "last 7 days of calls" the coach is given (PG-11). Only what an answer about progress needs; QA calls are
 * test calls and never count. Newest first, at most 14.
 */
export function summarizeRecentSessions(
  sessions: ReadonlyArray<{
    goalId?: string;
    lessonIndex?: number;
    startedAt?: string;
    status?: string;
    source?: string;
    review?: { lessonAdvanced?: boolean };
  }>,
  nowMs: number,
  timeZone?: string | null
): RecentSessionSummary[] {
  const cutoff = nowMs - COACH_RECENT_DAYS * 24 * 3600 * 1000;
  return sessions
    .filter((s) => s && s.source !== "qa" && typeof s.goalId === "string" && typeof s.startedAt === "string")
    .map((s) => ({ s, ms: Date.parse(s.startedAt as string) }))
    .filter(({ ms }) => Number.isFinite(ms) && ms >= cutoff && ms <= nowMs + 3600 * 1000)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, COACH_RECENT_MAX)
    .map(({ s, ms }) => ({
      date: zonedDateKey(ms, timeZone),
      goalId: s.goalId as string,
      lessonIndex: typeof s.lessonIndex === "number" ? s.lessonIndex : 0,
      status: typeof s.status === "string" ? s.status : "",
      ...(s.review?.lessonAdvanced === true ? { advanced: true } : {}),
    }));
}

/** Server side: keep only well-formed entries of the client's `recentSessions` (it is untrusted input). */
export function sanitizeRecentSessions(raw: unknown): RecentSessionSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentSessionSummary[] = [];
  for (const r of raw.slice(0, COACH_RECENT_MAX)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) continue;
    if (typeof o.goalId !== "string" || o.goalId.length > 40) continue;
    out.push({
      date: o.date,
      goalId: o.goalId,
      lessonIndex: typeof o.lessonIndex === "number" && Number.isFinite(o.lessonIndex) ? Math.trunc(o.lessonIndex) : 0,
      status: typeof o.status === "string" ? o.status.slice(0, 20) : "",
      ...(o.advanced === true ? { advanced: true } : {}),
    });
  }
  return out;
}
