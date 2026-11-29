/**
 * Small rules of the post-call review, kept free of browser / Firebase code so they can be
 * tested with `npm test`.
 */
import type { CallCorrection } from "../call/correctionMemo";

/** Keep only ids that were really in the list we sent to the model (it can invent or mix up ids). */
export function keepKnownIds(ids: unknown, allowed: Iterable<string | undefined>): string[] {
  const known = new Set<string>();
  for (const id of allowed) if (id) known.add(id);
  if (!Array.isArray(ids)) return [];
  return Array.from(new Set(ids.filter((id): id is string => typeof id === "string" && known.has(id))));
}

/** A call must last this long (seconds) ... */
export const MIN_ADVANCE_CALL_SEC = 180;
/** ... or the learner must have spoken in at least this many turns, before the lesson counts as done. */
export const MIN_ADVANCE_USER_TURNS = 4;

/**
 * PG-02: whether a finished call moves the learner on to the next lesson. Only the learner's own
 * speech was recorded (`sourceStt !== "none"`) AND the call was long enough (>= 180 s) or the
 * learner spoke enough (>= 4 turns). A call hung up after one sentence keeps the same lesson.
 * An unknown duration / turn count (undefined, NaN) counts as not met.
 */
export function shouldAdvanceLesson(o: {
  sourceStt: string | undefined;
  callDurationSec?: number;
  userTurnCount?: number;
}): boolean {
  if (!o.sourceStt || o.sourceStt === "none") return false;
  const sec = typeof o.callDurationSec === "number" && Number.isFinite(o.callDurationSec) ? o.callDurationSec : 0;
  const turns = typeof o.userTurnCount === "number" && Number.isFinite(o.userTurnCount) ? o.userTurnCount : 0;
  return sec >= MIN_ADVANCE_CALL_SEC || turns >= MIN_ADVANCE_USER_TURNS;
}

/** Number of non-empty learner turns in a live transcript (each item is one merged turn). */
export function countUserTurns(transcript: ReadonlyArray<{ role?: string; text?: string }> | null | undefined): number {
  if (!Array.isArray(transcript)) return 0;
  return transcript.filter((t) => t && t.role === "user" && typeof t.text === "string" && t.text.trim() !== "").length;
}

export interface MinutePartial {
  minuteIndex: number;
  transcript: string;
}

export interface MergedTranscript {
  text: string;
  /** "sttFinal": every minute came from the final pass. "sttPartial_fallback": some came from the in-call backup. */
  source: "sttFinal" | "sttPartial_fallback";
  /** Minutes that neither pass could transcribe. */
  missingMinutes: number[];
}

/**
 * Join the per-minute final transcripts. A minute whose final pass failed (null) is filled from
 * the in-call 1-minute backup of the same minute, instead of throwing the whole final transcript
 * away because one request failed.
 */
export function mergeMinuteTranscripts(finalByMinute: Array<string | null>, partials: MinutePartial[] = []): MergedTranscript {
  const backup = new Map<number, string>();
  for (const p of partials) if (p && typeof p.transcript === "string") backup.set(p.minuteIndex, p.transcript.trim());
  const texts: string[] = [];
  const missingMinutes: number[] = [];
  let usedBackup = false;
  finalByMinute.forEach((t, i) => {
    if (t !== null) {
      if (t.trim()) texts.push(t.trim());
      return;
    }
    const b = backup.get(i);
    if (b) {
      texts.push(b);
      usedBackup = true;
    } else {
      missingMinutes.push(i);
    }
  });
  return { text: texts.join("\n"), source: usedBackup ? "sttPartial_fallback" : "sttFinal", missingMinutes };
}

/**
 * Resolve the end timestamp (ms) for a session, using endedAt when present and falling back to
 * lastChunkAt || lastTranscriptAt for recovered sessions before falling back to nowMs.
 */
export function resolveSessionEndMs(
  session: { endedAt?: string; lastChunkAt?: string; lastTranscriptAt?: string } | null | undefined,
  nowMs: number = Date.now()
): number {
  for (const raw of [session?.endedAt, session?.lastChunkAt, session?.lastTranscriptAt]) {
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return nowMs;
}

/**
 * Resolve the goal for reviewing a session without silently substituting goals[0].
 * When the session's goalId is missing from the user's goals, canAdvanceGoal is false.
 */
export function resolveReviewSessionGoal<
  G extends {
    id: string;
    title: string;
    type: string;
    why: string;
    priority: number;
    tutorPrompt: string;
    lessons: { index: number; title: string; completed?: boolean }[];
    nextLessonIndex: number;
    status: "active" | "paused" | "done";
    updatedAt: string;
  },
>(
  goals: G[],
  session: { goalId?: string; lessonIndex: number },
  nowIso: string = new Date().toISOString()
): { goal: G; canAdvanceGoal: boolean } {
  const found = goals.find((g) => g.id === session.goalId);
  if (found) {
    return { goal: found, canAdvanceGoal: true };
  }
  const fallback = {
    id: session.goalId || "opic",
    title: session.goalId?.toUpperCase() || "영어 회화",
    type: "opic",
    why: "",
    priority: 1,
    tutorPrompt: "",
    lessons: [{ index: session.lessonIndex, title: `${session.lessonIndex}과` }],
    nextLessonIndex: session.lessonIndex,
    status: "active",
    updatedAt: nowIso,
  } as G;
  return { goal: fallback, canAdvanceGoal: false };
}

/**
 * Exclude unverified mistakes when passing knownPhrases to the supplement pass so an
 * unverified primary item cannot suppress a real mistake in the transcript.
 */
export function knownPhrasesForSupplement<T extends { myPhrase?: string; unverified?: boolean }>(
  mistakes: readonly T[] | null | undefined
): T[] {
  if (!Array.isArray(mistakes)) return [];
  return mistakes.filter((m): m is T => Boolean(m) && m.unverified !== true);
}

/** Per-minute final transcription requests in flight at once (QZ-08). */
export const TRANSCRIBE_CONCURRENCY = 2;
/** Client wait for /api/review. The server gives up on the model after REVIEW_GENERATE_TIMEOUT_MS (QZ-08). */
export const REVIEW_REQUEST_TIMEOUT_MS = 90_000;
export const REVIEW_GENERATE_TIMEOUT_MS = 75_000;

/**
 * Run `worker` over `items` with at most `limit` in flight; results keep the input order.
 * A rejecting worker rejects the whole call (workers here handle their own failures).
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(Math.floor(limit) || 1, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(lanes);
  return results;
}

export type TranscribeStopReason = "rate_limited" | "no_key";

/**
 * Why a transcription request failed in a way that retrying (or sending the next minutes) cannot fix: the user's
 * request limit is used up (HTTP 429, `rate_limited`), or the server has no Gemini key (`NO_SERVER_KEY`). The
 * transcription loop stops at once for these and the review falls back to the in-call transcript (QZ-17).
 */
export function transcribeStopReason(err: unknown): TranscribeStopReason | null {
  const e = err as { code?: unknown; status?: unknown } | null | undefined;
  if (!e || typeof e !== "object") return null;
  if (e.code === "rate_limited" || e.status === 429) return "rate_limited";
  if (e.code === "NO_SERVER_KEY" || e.code === "no_key") return "no_key";
  return null;
}

/**
 * The transcript saved right after the final transcription of an earlier try of this call's
 * review, when it can be used as is: a complete final pass (every minute from the final model),
 * not a fallback text. Returns null when the audio has to be transcribed again (QZ-08).
 */
export function reusableSttDraft(
  sttFinal: { transcript?: unknown; sourceStt?: unknown } | null | undefined
): string | null {
  if (!sttFinal || sttFinal.sourceStt !== "sttFinal") return null;
  const text = typeof sttFinal.transcript === "string" ? sttFinal.transcript.trim() : "";
  return text ? text : null;
}

/**
 * X-10: the call's own record for the review request. `inCallMemo` is the correction memo the tutor kept during the
 * call, `injectedMistakeIds` the due mistakes that were put into its prompt (ids that are still known to the review
 * are the ones it may grade). Both come from the session document; absent for calls made before this field.
 */
export function reviewCallContext(
  sess: { inCallMemo?: CallCorrection[]; injectedMistakeIds?: string[] } | null | undefined
): { inCallMemo?: CallCorrection[]; injectedMistakeIds?: string[] } {
  const memo = Array.isArray(sess?.inCallMemo)
    ? sess!.inCallMemo!
        .filter((c) => c && typeof c.myPhrase === "string" && typeof c.naturalPhrase === "string")
        .slice(0, 8)
        .map((c) => ({ myPhrase: c.myPhrase, naturalPhrase: c.naturalPhrase, ...(c.rule ? { rule: c.rule } : {}) }))
    : [];
  const ids = Array.isArray(sess?.injectedMistakeIds)
    ? Array.from(new Set(sess!.injectedMistakeIds!.filter((id) => typeof id === "string" && id))).slice(0, 3)
    : [];
  return {
    ...(memo.length > 0 ? { inCallMemo: memo } : {}),
    ...(ids.length > 0 ? { injectedMistakeIds: ids } : {}),
  };
}
