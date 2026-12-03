import type { KstDate } from '../../../shared/types/common.js';
import { lectureJobKey } from '../../lib/keys.js';

/** LectureModule 소유 저장 위치(§2.4). `DailyLecture` 경로는 MediaModule과 같은 함수를 쓴다(`media/paths.ts`). */
export const LECTURE_JOBS_COLLECTION = 'lecture_jobs';

/** lecture_jobs/{uid}_{date} (E-16, 멱등 키 uid + date). */
export function lectureJobDocPath(uid: string, date: KstDate): string {
  return `${LECTURE_JOBS_COLLECTION}/${lectureJobKey(uid, date)}`;
}

export { lectureDocPath } from '../media/paths.js';
export { mistakeDocPath, mistakesCollectionPath, usageDailyDocPath } from '../call/paths.js';
