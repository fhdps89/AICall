/**
 * Pure helpers of the 「목표별 진도 설정」 modal (PG-03). No Firebase / DOM, so plain node can
 * load them in tests.
 */
import { isTrackComplete, lastLessonIndex } from "../../data/lessonPace.ts";

export type InitialProgressMode = "onboarding" | "reset";

/** OPIc 1~3과 are done by the first-run learner (10/10, 10/11, 10/12), so first run suggests 4과. */
export const ONBOARDING_OPIC_START = 4;

interface ProgressGoal {
  id: string;
  status?: string;
  nextLessonIndex?: number;
  lessons: { index: number }[];
}

/**
 * Lesson to preselect for each goal.
 * - onboarding: OPIc 4과 (suggestion for the first run), other goals their stored lesson.
 * - reset: always the goal's current lesson. The 4과 default must never be used here: opening
 *   the modal and pressing save used to send OPIc back to lesson 4 whatever the real progress was.
 * A finished goal (or a stored index with no matching lesson) shows its last lesson.
 */
export function initialProgressMap(goals: readonly ProgressGoal[], mode: InitialProgressMode): Record<string, number> {
  const map: Record<string, number> = {};
  for (const g of goals) {
    if (mode === "onboarding" && g.id === "opic") {
      map[g.id] = ONBOARDING_OPIC_START;
      continue;
    }
    const stored = g.nextLessonIndex || 1;
    const exists = g.lessons.some((l) => l.index === stored);
    if (exists && !isTrackComplete(g)) {
      map[g.id] = stored;
    } else {
      map[g.id] = lastLessonIndex(g.lessons) ?? stored;
    }
  }
  return map;
}

export interface ProgressChange {
  goalId: string;
  nextLessonIndex: number;
  /** The goal was finished ("done"); choosing a lesson on purpose makes it active again. */
  reactivate: boolean;
}

/**
 * Only the goals whose chosen lesson differs from what is stored are written; a goal the learner
 * did not touch is left exactly as it is (including its `updatedAt`).
 * A finished goal whose last lesson is still selected counts as untouched.
 */
export function changedProgress(
  goals: readonly ProgressGoal[],
  chosen: Record<string, number>
): ProgressChange[] {
  const changes: ProgressChange[] = [];
  for (const g of goals) {
    const next = chosen[g.id];
    if (typeof next !== "number" || !Number.isFinite(next)) continue;
    if (!g.lessons.some((l) => l.index === next)) continue;
    const complete = isTrackComplete(g);
    if (complete) {
      if (next === (lastLessonIndex(g.lessons) ?? next)) continue;
      changes.push({ goalId: g.id, nextLessonIndex: next, reactivate: true });
    } else if (next !== (g.nextLessonIndex || 1)) {
      changes.push({ goalId: g.id, nextLessonIndex: next, reactivate: false });
    }
  }
  return changes;
}
