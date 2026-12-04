import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { UsageDaily } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type Db } from '../../lib/firestore.js';
import { UsageDailySchema } from '../../lib/schema/index.js';
import { log, type LogOptions } from '../../logger.js';
import { txReadUsage } from '../call/dailyLimit.js';
import { usageDailyDocPath } from '../call/paths.js';
import type { CapCode } from './limits.js';

/**
 * 개인 상한 429 건수(`UsageDaily.cap_429_count`, E-19 [보완 확정안]). 소유 모듈은 §3.6 #25에서 미정이라
 * 이 함수 하나만 이 필드를 쓴다(필드 소유표에는 아직 올리지 않는다). 일일 요약(API-51)이 건수만 읽는다.
 * 개인 상한 429는 운영 경보 문서를 만들지 않는다.
 */

const CAP_429_FIELDS = ['cap_429_count', 'updated_at'] as const;

export interface Cap429Target {
  uid: string;
  accountKind: AccountKind;
  /** 상한을 판정한 날짜(KST). */
  date: KstDate;
  code: CapCode;
}

/** 429 한 건을 더한다(트랜잭션 하나, 쓰기 1). 문서가 없으면 다른 카운터를 0으로 둔 새 문서를 만든다. */
export async function recordCap429(db: Db, clock: Clock, target: Cap429Target): Promise<void> {
  const path = usageDailyDocPath(target.uid, target.date);
  await db.runTransaction(async (tx) => {
    const existing = await txReadUsage(tx, target.uid, target.date);
    const updatedAt = Timestamp.fromDate(clock.now());
    if (existing === null) {
      const doc: UsageDaily = {
        uid: target.uid,
        date: target.date,
        account_kind: target.accountKind,
        call_sec_used: 0,
        call_sec_refunded: 0,
        call_starts: 0,
        lecture_success: 0,
        tts_sec_success: 0,
        tts_sec_failed: 0,
        coach_msgs: 0,
        coach_cost_usd: 0,
        cap_429_count: 1,
        updated_at: updatedAt,
      };
      txCreateValidated(tx, UsageDailySchema, path, doc);
      return;
    }
    const patch = { cap_429_count: existing.cap_429_count + 1, updated_at: updatedAt };
    assertOwnedKeys(patch, CAP_429_FIELDS);
    txUpdateValidated(tx, UsageDailySchema, path, patch);
  });
}

/**
 * 429 응답 직전에 부른다. 건수 기록이 실패해도 응답(429)은 그대로 나가야 하므로 오류를 삼키고 구조화 로그만 남긴다.
 * 로그에는 uid·이메일을 싣지 않는다.
 */
export async function noteCap429(db: Db, clock: Clock, target: Cap429Target, sink?: LogOptions['sink']): Promise<void> {
  const options: LogOptions = { clock, ...(sink ? { sink } : {}) };
  try {
    await recordCap429(db, clock, target);
    log({ stage: 'cap_429', status: 'ok', account_kind: target.accountKind, extra: { code: target.code } }, options);
  } catch (error) {
    log(
      {
        stage: 'cap_429',
        status: 'error',
        account_kind: target.accountKind,
        extra: { code: target.code, error_name: error instanceof Error ? error.name : 'unknown' },
      },
      options,
    );
  }
}
