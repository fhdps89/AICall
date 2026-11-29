/**
 * Pure lesson-pace calculation shared by progressAdjust and db.ts.
 * Kept free of Firebase and DOM so plain node can load it directly.
 */
import { normalizeLessonsPerCall } from "./planValidation.ts";

/** Returns the highest numeric lesson index in a goal's lessons array, or null when unknown/empty. */
export function lastLessonIndex(lessons: unknown): number | null {
  if (!Array.isArray(lessons) || lessons.length === 0) return null;
  let max: number | null = null;
  for (const lesson of lessons) {
    if (lesson && typeof lesson === "object") {
      const idx = (lesson as { index?: unknown }).index;
      if (typeof idx === "number" && Number.isFinite(idx)) {
        if (max === null || idx > max) max = idx;
      }
    }
  }
  return max;
}

/**
 * Computes the next lesson index after completing `completedLessonIndex` with `lessonsPerCall`.
 * Never skips the final lesson (`lastLesson`): if already at/past `lastLesson` or `lastLesson === null`,
 * advances by 1; otherwise advances by pace up to `lastLesson`.
 */
export function paceTarget(
  completedLessonIndex: number,
  lessonsPerCall: unknown,
  lastLesson: number | null
): number {
  const pace = normalizeLessonsPerCall(lessonsPerCall);
  if (lastLesson === null || completedLessonIndex >= lastLesson) {
    return completedLessonIndex + 1;
  }
  return Math.min(completedLessonIndex + pace, lastLesson);
}

/**
 * Returns the new `nextLessonIndex` to store after a completed call, or `null` if `currentNext`
 * is already at or ahead of the target (so reviewing an older call never moves progress backwards).
 */
export function nextIndexAfterCompletedCall(o: {
  completedLessonIndex: number;
  currentNext: number;
  lessonsPerCall: unknown;
  lastLesson: number | null;
}): number | null {
  const t = paceTarget(o.completedLessonIndex, o.lessonsPerCall, o.lastLesson);
  if (o.currentNext >= t) return null;
  return t;
}

/** Returns the lowest numeric lesson index in a goal's lessons array, or null when unknown/empty. */
export function firstLessonIndex(lessons: unknown): number | null {
  if (!Array.isArray(lessons) || lessons.length === 0) return null;
  let min: number | null = null;
  for (const lesson of lessons) {
    if (lesson && typeof lesson === "object") {
      const idx = (lesson as { index?: unknown }).index;
      if (typeof idx === "number" && Number.isFinite(idx)) {
        if (min === null || idx < min) min = idx;
      }
    }
  }
  return min;
}

/**
 * True when the learner has finished every lesson of a track: `status` is "done", or (older data
 * written before the "done" transition existed) `nextLessonIndex` already points past the last
 * lesson. Reading it this way needs no data migration: the home card for such a goal used to be
 * stuck on 「목표 데이터를 불러오는 중입니다...」 because lesson `last+1` does not exist (PG-01).
 */
export function isTrackComplete(goal: {
  status?: string;
  nextLessonIndex?: unknown;
  lessons?: unknown;
}): boolean {
  if (goal.status === "done") return true;
  const last = lastLessonIndex(goal.lessons);
  if (last === null) return false;
  const next = Number(goal.nextLessonIndex);
  return Number.isFinite(next) && next > last;
}

export interface GoalAdvance {
  nextLessonIndex: number;
  /** true when this call finished the last lesson: the goal becomes `status: "done"`. */
  completed: boolean;
}

/**
 * What to store on the goal after a completed call (PG-01).
 *
 * Finishing the last lesson no longer stores `last+1` (a lesson that does not exist); progress
 * stays on the last lesson and the goal is marked done. Everything else follows
 * `nextIndexAfterCompletedCall`, so progress still never moves backwards. A goal that is already
 * done is left alone: the only way back is the learner's explicit 「1과부터 다시 시작」.
 */
export function goalAdvanceAfterCompletedCall(o: {
  completedLessonIndex: number;
  currentNext: number;
  lessonsPerCall: unknown;
  lastLesson: number | null;
  status?: string;
}): GoalAdvance | null {
  if (o.status === "done") return null;
  if (o.lastLesson !== null && o.completedLessonIndex >= o.lastLesson) {
    // Keep a stored index that is already at/after the last lesson; never lower it.
    return { nextLessonIndex: Math.max(o.currentNext, o.lastLesson), completed: true };
  }
  const next = nextIndexAfterCompletedCall(o);
  return next === null ? null : { nextLessonIndex: next, completed: false };
}
