import type { CurriculumId } from '../../../shared/types/common.js';
import type { Plan, Progress } from '../../../shared/types/entities.js';
import type { CoachPlanView } from '../../../shared/types/api.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { effectiveLessonCount, nextLessonIndex } from '../../domain/lessonPace.js';
import type { LiveProgress, ProgressContext } from '../../domain/coach/progressAdjust.js';

/** 서버 표시용 목록 이름(클라이언트 Onboarding 표와 같은 값). */
export const CURRICULUM_LABEL_KO: Record<CurriculumId, string> = { us_travel: '미국 여행', opic: 'OPIC' };

/**
 * 지금 Plan·Progress에서 계산한 위치(`lessonPace.nextLessonIndex`, 저장하지 않음). S5b-1은 custom_topics를 쓰지 않으므로
 * 유효 과 수는 정적 목록 + custom_topics 수 그대로다(S5b-2가 유효 목록으로 바꾼다).
 */
export function liveProgressOf(plan: Plan, progress: Progress): LiveProgress & { completed: boolean } {
  const lessonCount = effectiveLessonCount(loadCurriculum(plan.curriculum_id).length, plan.custom_topics);
  const pace = nextLessonIndex(plan, progress, lessonCount);
  return {
    index: pace.index,
    completed: pace.completed,
    lesson_count: lessonCount,
    completed_calls: progress.completed_calls,
    lessons_per_call: plan.lessons_per_call,
  };
}

export function progressContextOf(plan: Plan, progress: Progress, todayKst: string, userText?: string): ProgressContext {
  const live = liveProgressOf(plan, progress);
  return {
    listLabel: CURRICULUM_LABEL_KO[plan.curriculum_id],
    lessonCount: live.lesson_count,
    currentIndex: live.index,
    completed: live.completed,
    lessonsPerCall: plan.lessons_per_call,
    completedCalls: progress.completed_calls,
    weeklyPattern: plan.weekly_pattern,
    lessonTime: plan.lesson_time,
    todayKst,
    ...(userText !== undefined ? { userText } : {}),
  };
}

export function planViewOf(plan: Plan, progress: Progress): CoachPlanView {
  const live = liveProgressOf(plan, progress);
  return { curriculum_id: plan.curriculum_id, next_lesson_index: live.index, lessons_per_call: plan.lessons_per_call, curriculum_done: live.completed };
}
