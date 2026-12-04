import type { CurriculumId } from '../../../shared/types/common.js';
import type { Plan, Progress } from '../../../shared/types/entities.js';
import type { CoachPlanView } from '../../../shared/types/api.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { nextEffectiveLesson } from '../../domain/lessonPace.js';
import type { LiveProgress, ProgressContext } from '../../domain/coach/progressAdjust.js';

/** 서버 표시용 목록 이름(클라이언트 Onboarding 표와 같은 값). */
export const CURRICULUM_LABEL_KO: Record<CurriculumId, string> = { us_travel: '미국 여행', opic: 'OPIC' };

/**
 * 지금 Plan·Progress에서 유효 목록(정적 목록 + `custom_topics`) 기준으로 계산한 위치(저장하지 않음).
 */
export function liveProgressOf(
  plan: Plan,
  progress: Progress,
): LiveProgress & { completed: boolean; raw: number; lesson_title_en: string } {
  const eff = nextEffectiveLesson(plan, progress, loadCurriculum(plan.curriculum_id));
  return {
    index: eff.index,
    completed: eff.completed,
    raw: eff.raw,
    lesson_count: eff.lessons.length,
    lesson_title_en: eff.lesson.title_en,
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
