import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import type { CurriculumId } from '../../../shared/types/common.js';
import type { Progress } from '../../../shared/types/entities.js';

/** accounts/{uid}/progress/{curriculum_id} (ReviewModule 소유). */
export function progressDocPath(uid: string, curriculumId: CurriculumId): string {
  return `accounts/${uid}/progress/${curriculumId}`;
}

/** 목록별 빈 Progress: 정상 통화 0회, 완료한 과 0개. */
export function createEmptyProgress(uid: string, curriculumId: CurriculumId, clock: Clock): Progress {
  return {
    uid,
    curriculum_id: curriculumId,
    completed_calls: 0,
    completed_lesson_count: 0,
    last_normal_call_at: null,
    updated_at: Timestamp.fromDate(clock.now()),
  };
}
