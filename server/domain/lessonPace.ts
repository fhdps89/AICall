import type { CustomTopic, Plan, Progress } from '../../shared/types/entities.js';

export type LessonPaceInput = Pick<Plan, 'anchor_lesson_index' | 'anchor_completed_calls' | 'lessons_per_call'>;
export type LessonPaceProgress = Pick<Progress, 'completed_calls'>;

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`nextLessonIndex: ${name} must be a non-negative integer`);
  }
}

/** 유효 과 수 = 기본 목록 과 수 + 끼워 넣은 사용자 주제 수(§3.5 2). */
export function effectiveLessonCount(baseCount: number, customTopics: readonly Pick<CustomTopic, 'topic_id'>[]): number {
  if (!Number.isInteger(baseCount) || baseCount < 0) {
    throw new RangeError('effectiveLessonCount: baseCount must be a non-negative integer');
  }
  return baseCount + customTopics.length;
}

/**
 * 다음 수업 위치(§3.5 2, [보완 확정안] 완료 여부 구분 반환).
 * `raw = anchor_lesson_index + max(0, completed_calls - anchor_completed_calls) * lessons_per_call`.
 * 마지막 과에서 멈추고(`index = min(raw, effectiveCount - 1)`), 마지막 과를 마쳐 `raw >= effectiveCount`가 되면 `completed`.
 * 현재 plan·progress만 보는 순수 함수라 기준점·속도를 바꿔도 과거 통화는 소급되지 않는다(기준점이 새 출발점).
 */
export function nextLessonIndex(
  plan: LessonPaceInput,
  progress: LessonPaceProgress,
  effectiveCount: number,
): { index: number; completed: boolean } {
  if (!Number.isInteger(effectiveCount) || effectiveCount < 1) {
    throw new RangeError('nextLessonIndex: effectiveCount must be an integer >= 1');
  }
  assertNonNegativeInt('anchor_lesson_index', plan.anchor_lesson_index);
  assertNonNegativeInt('anchor_completed_calls', plan.anchor_completed_calls);
  assertNonNegativeInt('completed_calls', progress.completed_calls);
  if (![1, 2, 3].includes(plan.lessons_per_call)) {
    throw new RangeError('nextLessonIndex: lessons_per_call must be 1, 2 or 3');
  }
  const raw =
    plan.anchor_lesson_index +
    Math.max(0, progress.completed_calls - plan.anchor_completed_calls) * plan.lessons_per_call;
  return { index: Math.min(raw, effectiveCount - 1), completed: raw >= effectiveCount };
}
