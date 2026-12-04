import { Timestamp } from 'firebase-admin/firestore';
import type { LectureEventKind } from '../../../shared/types/api.js';
import type { KstDate } from '../../../shared/types/common.js';
import type { DailyLecture } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { DailyLectureSchema } from '../../lib/schema/index.js';
import { lectureDocPath } from './paths.js';

/** E-14 열람 이벤트 필드(LectureModule 소유, §2.4). */
type LectureEventField = 'opened_at' | 'played_at' | 'completed_at' | 'downloaded_at';
const EVENT_FIELDS: readonly LectureEventField[] = ['opened_at', 'played_at', 'completed_at', 'downloaded_at'];

export const LECTURE_EVENT_FIELD: Record<LectureEventKind, LectureEventField> = {
  open: 'opened_at',
  play: 'played_at',
  complete: 'completed_at',
  download: 'downloaded_at',
};

export function isLectureEventKind(value: string): value is LectureEventKind {
  return Object.prototype.hasOwnProperty.call(LECTURE_EVENT_FIELD, value);
}

export type LectureEventResult = 'recorded' | 'already' | 'not_found';

/**
 * 열람 이벤트 4종(API-25~28)의 첫 시각만 기록한다. 트랜잭션 안에서 읽고, 그 필드가 비어 있을 때만 그 필드 하나를 쓴다.
 * 같은 필드를 다시 부르면 쓰기 0(`already`). 강의 문서가 없으면 쓰기 0(`not_found`, 호출 쪽이 404).
 */
export async function recordLectureEvent(
  deps: { db: Db; clock: Clock },
  uid: string,
  date: KstDate,
  kind: LectureEventKind,
): Promise<LectureEventResult> {
  const field = LECTURE_EVENT_FIELD[kind];
  const path = lectureDocPath(uid, date);
  return deps.db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (data === null) return 'not_found';
    const lecture = DailyLectureSchema.parse(data) as DailyLecture;
    if (lecture[field] !== null) return 'already';
    const patch: OwnedPatch<DailyLecture, LectureEventField> = { [field]: Timestamp.fromDate(deps.clock.now()) };
    assertOwnedKeys(patch, EVENT_FIELDS);
    txUpdateValidated(tx, DailyLectureSchema, path, patch);
    return 'recorded';
  });
}
