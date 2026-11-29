/**
 * Small rules of the post-call review, kept free of browser / Firebase code so they can be
 * tested with `npm test`.
 */

/** Keep only ids that were really in the list we sent to the model (it can invent or mix up ids). */
export function keepKnownIds(ids: unknown, allowed: Iterable<string | undefined>): string[] {
  const known = new Set<string>();
  for (const id of allowed) if (id) known.add(id);
  if (!Array.isArray(ids)) return [];
  return Array.from(new Set(ids.filter((id): id is string => typeof id === "string" && known.has(id))));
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
