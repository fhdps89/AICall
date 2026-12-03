import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import type { CurriculumId } from '../../../shared/types/common.js';
import type { Plan } from '../../../shared/types/entities.js';

/** accounts/{uid}/plan/{curriculum_id} (PlanModule 소유). */
export function planDocPath(uid: string, curriculumId: CurriculumId): string {
  return `accounts/${uid}/plan/${curriculumId}`;
}

/** 목록별 Plan 기본값: 기준점 0/0, 1과씩, 요일 패턴·분·시각 미설정, 끼워 넣은 주제 없음. */
export function createDefaultPlan(uid: string, curriculumId: CurriculumId, clock: Clock): Plan {
  return {
    uid,
    curriculum_id: curriculumId,
    anchor_lesson_index: 0,
    anchor_completed_calls: 0,
    lessons_per_call: 1,
    weekly_pattern: null,
    minutes_per_day: null,
    lesson_time: null,
    custom_topics: [],
    updated_at: Timestamp.fromDate(clock.now()),
  };
}
