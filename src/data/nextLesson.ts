import { DEFAULT_WEEKLY_PATTERN, addDaysKst, kstWeekdayKey } from "./progressAdjust.ts";
import type { DayKey } from "./planValidation.ts";

export interface NextLesson {
  goalId: string;
  lessonIndex: number;
  title: string;
}

interface GoalLike {
  id: string;
  nextLessonIndex: number;
  status?: string;
  lessons: ReadonlyArray<{ index: number; title: string }>;
}

/** The morning lecture is made at 05:00 KST: a sync before that hour is for today's lecture, a later one for tomorrow's. */
export const LECTURE_GENERATION_HOUR_KST = 5;

/**
 * X-12: the lesson the next morning lecture can preview: the first active track on the next scheduled day (KST,
 * the day the server's lecture belongs to), at that track's current `nextLessonIndex`. Null when nothing is
 * scheduled in the coming week or the lesson list has no such index.
 */
export function pickNextLesson(
  goals: ReadonlyArray<GoalLike>,
  weeklyPattern: Partial<Record<DayKey, string[]>> | undefined,
  todayKst: string,
  kstHour: number
): NextLesson | null {
  const pattern = weeklyPattern ?? DEFAULT_WEEKLY_PATTERN;
  const start = kstHour < LECTURE_GENERATION_HOUR_KST ? 0 : 1;
  for (let offset = start; offset < start + 7; offset++) {
    const day = addDaysKst(todayKst, offset);
    const ids = pattern[kstWeekdayKey(day)];
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      const goal = goals.find((g) => g.id === id);
      if (!goal || (goal.status && goal.status !== "active")) continue;
      const lesson = goal.lessons.find((l) => l.index === goal.nextLessonIndex);
      if (lesson) return { goalId: goal.id, lessonIndex: lesson.index, title: lesson.title };
    }
  }
  return null;
}
