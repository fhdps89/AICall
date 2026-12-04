import { Timestamp } from 'firebase-admin/firestore';
import type { KstDate } from '../../../shared/types/common.js';
import type { DailyLecture } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { DailyLectureSchema } from '../../lib/schema/index.js';
import { lectureDocPath } from './paths.js';

/** E-14 발송 기록 필드(LectureModule 소유, §2.4). */
type DeliveryField = 'delivered_at' | 'delivered_channel' | 'delivery_skipped';
const DELIVERY_FIELDS: readonly DeliveryField[] = ['delivered_at', 'delivered_channel', 'delivery_skipped'];

export type MarkDeliveredResult = 'recorded' | 'already' | 'not_found';

/**
 * 웹 푸시 발송 성공(구독 1개 이상 2xx)을 기록한다: `delivered_at`·`delivered_channel='web_push'`, 건너뜀 표시는 지운다.
 * 트랜잭션 안에서 다시 읽고, 이미 발송 기록이 있으면 쓰지 않는다(겹친 실행·재시도에 멱등).
 * 발송 도중 재생성이 끝나 대본·파일이 바뀌어도 알림은 이미 나갔으므로 기록한다(재생성은 발송 필드를 건드리지 않는다).
 */
export async function markLectureDelivered(db: Db, clock: Clock, uid: string, date: KstDate): Promise<MarkDeliveredResult> {
  const path = lectureDocPath(uid, date);
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (data === null) return 'not_found';
    const lecture = DailyLectureSchema.parse(data) as DailyLecture;
    if (lecture.delivered_at !== null) return 'already';
    const patch: OwnedPatch<DailyLecture, DeliveryField> = {
      delivered_at: Timestamp.fromDate(clock.now()),
      delivered_channel: 'web_push',
      delivery_skipped: null,
    };
    assertOwnedKeys(patch, DELIVERY_FIELDS);
    txUpdateValidated(tx, DailyLectureSchema, path, patch);
    return 'recorded';
  });
}

/**
 * 활성 구독이 없어 보내지 못했음을 `delivery_skipped='no_subscription'`으로 남긴다(07:15 알림 제외, 일일 요약에만).
 * 이미 발송됐거나 이미 같은 표시가 있으면 쓰지 않는다. 나중에 구독이 생기면 다음 점검이 보내고 표시를 지운다.
 */
export async function markLectureNoSubscription(db: Db, uid: string, date: KstDate): Promise<boolean> {
  const path = lectureDocPath(uid, date);
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (data === null) return false;
    const lecture = DailyLectureSchema.parse(data) as DailyLecture;
    if (lecture.delivered_at !== null || lecture.delivery_skipped === 'no_subscription') return false;
    const patch: OwnedPatch<DailyLecture, DeliveryField> = { delivery_skipped: 'no_subscription' };
    assertOwnedKeys(patch, DELIVERY_FIELDS);
    txUpdateValidated(tx, DailyLectureSchema, path, patch);
    return true;
  });
}
