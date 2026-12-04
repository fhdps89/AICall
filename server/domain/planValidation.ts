import type { DayKey, Plan, WeeklyPattern } from '../../shared/types/entities.js';
// 주의: 이 plan 스키마 모듈은 firebase-admin을 불러온다(Timestamp 때문에).
import { DAY_KEYS, LessonTimeSchema, LessonsPerCallSchema, MinutesPerDaySchema, WeeklyPatternSchema } from '../lib/schema/plan.js';

export { DAY_KEYS };

export const MIN_LESSONS_PER_CALL = 1;
export const MAX_LESSONS_PER_CALL = 3;

/**
 * 코치 제안이 바꿀 수 있는 Plan 필드. weekly_pattern 형식은 S5b-1에서 확정했지만(`WeeklyPatternSchema`),
 * 이 단계의 코치 의도 5가지는 요일 패턴을 바꾸지 않으므로 패치에 넣지 않는다.
 */
export type PlanPatch = Partial<
  Pick<Plan, 'anchor_lesson_index' | 'anchor_completed_calls' | 'lessons_per_call' | 'minutes_per_day' | 'lesson_time'>
>;

/** `minutes_per_day`: null(미설정) 또는 5..10 정수만. */
export function validateMinutesPerDay(value: unknown): value is number | null {
  return value === null || MinutesPerDaySchema.safeParse(value).success;
}

/** `lessons_per_call`: 1..3 정수만. 0·4는 거부한다. */
export function validateLessonsPerCall(value: unknown): value is 1 | 2 | 3 {
  return LessonsPerCallSchema.safeParse(value).success;
}

/** 읽기 때 정규화: 정수는 1..3으로 맞추고, 정수가 아니거나 없으면 1. (쓰기 검증은 validateLessonsPerCall) */
export function normalizeLessonsPerCall(value: unknown): 1 | 2 | 3 {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return MIN_LESSONS_PER_CALL;
  }
  if (value < MIN_LESSONS_PER_CALL) {
    return MIN_LESSONS_PER_CALL;
  }
  if (value > MAX_LESSONS_PER_CALL) {
    return MAX_LESSONS_PER_CALL;
  }
  return value as 1 | 2 | 3;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * LLM 코치가 준 `after` 스냅샷에서 유효한 Plan 필드만 남긴다. 숫자는 문자열 변환 없이 숫자 그대로만 받는다.
 *  - anchor_lesson_index: 0..lessonCount-1 정수
 *  - anchor_completed_calls: 0 이상 정수
 *  - lessons_per_call: 1..3 정수
 *  - minutes_per_day: null 또는 5..10 정수
 *  - lesson_time: null 또는 'HH:mm'
 */
export function sanitizePlanPatch(after: unknown, options: { lessonCount: number }): PlanPatch {
  const out: PlanPatch = {};
  if (typeof after !== 'object' || after === null || Array.isArray(after)) {
    return out;
  }
  const source = after as Record<string, unknown>;
  const { lessonCount } = options;

  const anchor = source.anchor_lesson_index;
  if (isNonNegativeInt(anchor) && Number.isInteger(lessonCount) && anchor < lessonCount) {
    out.anchor_lesson_index = anchor;
  }
  if (isNonNegativeInt(source.anchor_completed_calls)) {
    out.anchor_completed_calls = source.anchor_completed_calls;
  }
  if (validateLessonsPerCall(source.lessons_per_call)) {
    out.lessons_per_call = source.lessons_per_call;
  }
  if (source.minutes_per_day !== undefined && validateMinutesPerDay(source.minutes_per_day)) {
    out.minutes_per_day = source.minutes_per_day;
  }
  const lessonTime = source.lesson_time;
  if (lessonTime === null || (typeof lessonTime === 'string' && LessonTimeSchema.safeParse(lessonTime).success)) {
    out.lesson_time = lessonTime;
  }
  return out;
}

/** 쓸 만한 값이 하나도 남지 않았으면 true(변경이 아무 일도 하지 않는다). */
export function isEmptyPlanPatch(patch: PlanPatch): boolean {
  return Object.keys(patch).length === 0;
}

/** `weekly_pattern`: null(미설정) 또는 일곱 요일 키가 모두 있는 요일 → boolean. */
export function validateWeeklyPattern(value: unknown): value is WeeklyPattern | null {
  return value === null || WeeklyPatternSchema.safeParse(value).success;
}

/**
 * 그 요일에 수업이 있는지. 패턴이 null(미설정)이면 매일 수업으로 본다.
 * 현행 `nextLessonDate`가 쓰던 「요일에 그 트랙이 배정됐는가」를 단일 목록으로 줄인 판정이다.
 */
export function isLessonDay(pattern: WeeklyPattern | null, day: DayKey): boolean {
  return pattern === null ? true : pattern[day] === true;
}
