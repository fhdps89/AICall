import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { UsageDaily } from '../../../shared/types/entities.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type DbTransaction } from '../../lib/firestore.js';
import { UsageDailySchema } from '../../lib/schema/index.js';
import { usageDailyDocPath } from './paths.js';

/** UsageDaily에서 LectureModule이 쓰는 필드(§2.4)와 공통 `updated_at`. */
export const USAGE_LECTURE_FIELDS = ['lecture_success', 'tts_sec_success', 'tts_sec_failed', 'updated_at'] as const;

export interface LectureUsageIncrement {
  uid: string;
  date: KstDate;
  accountKind: AccountKind;
  now: Date;
  lectureSuccess?: number;
  ttsSecSuccess?: number;
  ttsSecFailed?: number;
}

/** 소수 첫째 자리까지(합계가 부동소수 오차로 경계를 넘지 않게). */
export function roundSec(sec: number): number {
  return Math.round(Math.max(0, sec) * 10) / 10;
}

/**
 * 강의 사용량 증가. 문서가 없으면 다른 모듈 필드를 0으로 둔 새 문서를 만든다.
 * `existing`은 같은 트랜잭션에서 먼저 읽은 값이어야 한다(모든 읽기 뒤에 쓴다).
 */
export function txIncrementLectureUsage(tx: DbTransaction, existing: UsageDaily | null, inc: LectureUsageIncrement): UsageDaily {
  const path = usageDailyDocPath(inc.uid, inc.date);
  const updatedAt = Timestamp.fromDate(inc.now);
  const lecture = inc.lectureSuccess ?? 0;
  const success = roundSec(inc.ttsSecSuccess ?? 0);
  const failed = roundSec(inc.ttsSecFailed ?? 0);
  if (existing === null) {
    const doc: UsageDaily = {
      uid: inc.uid,
      date: inc.date,
      account_kind: inc.accountKind,
      call_sec_used: 0,
      call_sec_refunded: 0,
      call_starts: 0,
      lecture_success: lecture,
      tts_sec_success: success,
      tts_sec_failed: failed,
      coach_msgs: 0,
      coach_cost_usd: 0,
      cap_429_count: 0,
      updated_at: updatedAt,
    };
    txCreateValidated(tx, UsageDailySchema, path, doc);
    return doc;
  }
  const patch = {
    lecture_success: existing.lecture_success + lecture,
    tts_sec_success: roundSec(existing.tts_sec_success + success),
    tts_sec_failed: roundSec(existing.tts_sec_failed + failed),
    updated_at: updatedAt,
  };
  assertOwnedKeys(patch, USAGE_LECTURE_FIELDS);
  txUpdateValidated(tx, UsageDailySchema, path, patch);
  return { ...existing, ...patch };
}
