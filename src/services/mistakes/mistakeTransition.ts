/**
 * Single source of truth for how a mistake's review state moves (X-08).
 *
 * Quiz, morning lecture, and post-call review all used to carry their own copy of these
 * rules (and disagreed). Everything now goes through `applyMistakeOutcome`, which is pure:
 * it only computes the fields to write, so it can be tested without Firebase.
 *
 *   event               reviewing / deferred                         graduated
 *   quiz_pass           stage 1→3→7→14; graduate only at 14          unchanged
 *   quiz_fail           stage 1, reviewing, tomorrow, lastFailedAt   unchanged
 *   lesson_complete     stage 1→3→7→14; at 14 → deferred             unchanged
 *   call_used_correctly stage 1→3→7→14; graduate only at 14          unchanged
 *   call_repeated       stage 1, reviewing, tomorrow, reopenCount+1  reopened the same way
 *
 * `on_hold` items are never touched.
 */
import type { MistakeStage, MistakeStatus } from "../firebase/db";

export type MistakeEvent =
  | "quiz_pass"
  | "quiz_fail"
  | "lesson_complete"
  | "call_used_correctly"
  | "call_repeated";

/** The fields of a mistake document that the transition reads. */
export interface MistakeStateLike {
  stage?: number;
  status?: string;
  nextReviewAt?: string;
  reopenCount?: number;
}

/** Fields to write on the mistake document (empty when nothing changes). */
export interface MistakePatch {
  stage?: MistakeStage;
  status?: MistakeStatus;
  nextReviewAt?: string;
  nextReviewDate?: string;
  updatedAt?: string;
  graduatedAt?: string;
  graduatedReason?: string;
  lastFailedAt?: string;
  reopenCount?: number;
  reopenedAt?: string;
  lastLessonAdvanceAt?: string;
}

export interface MistakeOutcome {
  changed: boolean;
  prevStage: MistakeStage;
  stage: MistakeStage;
  status: MistakeStatus;
  nextReviewAt: string;
  patch: MistakePatch;
}

export const MISTAKE_STAGES: readonly MistakeStage[] = [1, 3, 7, 14];

/**
 * Snap any stored stage to the nearest known stage. Missing, non-numeric, or non-positive
 * values become 1; a tie between two stages goes to the lower one so a corrupt value never
 * promotes faster than a clean one.
 */
export function normalizeStage(raw: unknown): MistakeStage {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 1) return 1;
  let best: MistakeStage = 1;
  let bestDist = Math.abs(n - 1);
  for (const s of MISTAKE_STAGES) {
    const d = Math.abs(n - s);
    if (d < bestDist) {
      best = s;
      bestDist = d;
    }
  }
  return best;
}

function nextStage(stage: MistakeStage): MistakeStage {
  const i = MISTAKE_STAGES.indexOf(stage);
  return MISTAKE_STAGES[Math.min(i + 1, MISTAKE_STAGES.length - 1)];
}

/** Add days to a YYYY-MM-DD date (calendar arithmetic, no timezone involved). */
export function addDaysYmd(ymd: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  const base = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : new Date(Number.NaN);
  base.setUTCDate(base.getUTCDate() + days);
  const y = base.getUTCFullYear();
  const mo = String(base.getUTCMonth() + 1).padStart(2, "0");
  const d = String(base.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

function unchanged(mistake: MistakeStateLike, stage: MistakeStage): MistakeOutcome {
  const status = (mistake.status as MistakeStatus) || "reviewing";
  return {
    changed: false,
    prevStage: stage,
    stage,
    status,
    nextReviewAt: mistake.nextReviewAt || "",
    patch: {},
  };
}

/**
 * Compute the state change for one event. `todayKst` is the KST date (YYYY-MM-DD) the event
 * happens on; `nowIso` stamps `updatedAt` and friends (injectable so tests are deterministic).
 */
export function applyMistakeOutcome(
  mistake: MistakeStateLike,
  event: MistakeEvent,
  todayKst: string,
  nowIso: string = new Date().toISOString()
): MistakeOutcome {
  const prevStage = normalizeStage(mistake.stage);
  const status = mistake.status;
  if (status === "on_hold") return unchanged(mistake, prevStage);
  if (status === "graduated" && event !== "call_repeated") return unchanged(mistake, prevStage);

  const tomorrow = addDaysYmd(todayKst, 1);

  const build = (
    stage: MistakeStage,
    nextStatus: MistakeStatus,
    nextReviewAt: string,
    extra: Partial<MistakePatch> = {}
  ): MistakeOutcome => ({
    changed: true,
    prevStage,
    stage,
    status: nextStatus,
    nextReviewAt,
    patch: {
      stage,
      status: nextStatus,
      nextReviewAt,
      nextReviewDate: nextReviewAt,
      updatedAt: nowIso,
      ...extra,
    },
  });

  switch (event) {
    case "quiz_pass":
    case "call_used_correctly": {
      const reason = event === "quiz_pass" ? "quiz_passed" : "call_used_correctly";
      if (prevStage === 14) {
        return build(14, "graduated", mistake.nextReviewAt || todayKst, {
          graduatedAt: nowIso,
          graduatedReason: reason,
        });
      }
      const stage = nextStage(prevStage);
      return build(stage, "reviewing", addDaysYmd(todayKst, stage));
    }
    case "quiz_fail":
      return build(1, "reviewing", tomorrow, { lastFailedAt: todayKst });
    case "lesson_complete": {
      if (prevStage === 14) {
        // Heard the 14-day lecture but has not passed the quiz yet: hold it at the top of the list.
        return build(14, "deferred", todayKst, { lastLessonAdvanceAt: nowIso });
      }
      const stage = nextStage(prevStage);
      return build(stage, "reviewing", addDaysYmd(todayKst, stage), { lastLessonAdvanceAt: nowIso });
    }
    case "call_repeated": {
      const prevReopen = Number.isFinite(Number(mistake.reopenCount)) ? Number(mistake.reopenCount) : 0;
      return build(1, "reviewing", tomorrow, { reopenCount: prevReopen + 1, reopenedAt: nowIso });
    }
    default:
      return unchanged(mistake, prevStage);
  }
}

/** Normalised key used to recognise the same mistake showing up again (QZ-13). */
export function mistakeDedupeKey(m: { myPhrase?: string; naturalPhrase?: string }): string {
  const norm = (s: unknown) =>
    String(s || "")
      .toLowerCase()
      .replace(/[‘’]/g, "'")
      .replace(/[^\p{L}\p{N}'\s]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  const mine = norm(m.myPhrase);
  const natural = norm(m.naturalPhrase);
  if (!mine || !natural) return "";
  return `${mine}\u0000${natural}`;
}
