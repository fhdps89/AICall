import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { UsageDaily } from '../../../shared/types/entities.js';
import { CALL_MIN_START_REMAINING_SEC, CALL_WRAP_UP_REMAINING_SEC, DAILY_CALL_SEC_LIMIT } from '../../config/caps.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type Db, type DbTransaction } from '../../lib/firestore.js';
import { UsageDailySchema } from '../../lib/schema/index.js';
import { netCallSec } from '../caps/limits.js';
import { usageDailyDocPath } from './paths.js';

/**
 * 하루 통화 상한. 남은 상한 = 상한 - (사용분 - 보상분). 자정을 걸친 통화는 `started_at`의 KST 날짜에 귀속한다.
 * 시작할 때 남은 상한이 60초 미만이면 시작을 거부하고, 통화 중 남은 60초에 마무리 유도, 0초에 `limit_reached`로 끝낸다([제안치]).
 * 통화 시작 횟수 8회 상한(429 `CAP_CALL_STARTS`)과 시작 판정 전체는 `modules/caps/limits.ts`(S5-3)가 한다.
 */

const USAGE_CALL_FIELDS = ['call_sec_used', 'call_sec_refunded', 'call_starts', 'updated_at'] as const;

export function dailyCallLimitSec(kind: AccountKind): number {
  return DAILY_CALL_SEC_LIMIT[kind];
}

/** 남은 상한(초, 0 이상). 사용 기록이 없으면 상한 전체. 보상분이 사용분보다 커도 순사용은 0 아래로 내려가지 않는다(S5-3). */
export function remainingCallSec(
  limitSec: number,
  usage: Pick<UsageDaily, 'call_sec_used' | 'call_sec_refunded'> | null,
): number {
  return Math.max(0, limitSec - netCallSec(usage));
}

/** 시작 가능: 남은 상한이 60초 이상(59초 거부, 60초 허용). */
export function canStartCall(remainingSec: number): boolean {
  return remainingSec >= CALL_MIN_START_REMAINING_SEC;
}

export type LimitAction = 'none' | 'wrap_up' | 'limit_reached';

/**
 * 통화 한 건의 상한 판정기. 시작 때 남은 상한을 받아 경과 초마다 판정한다(시각은 받은 프레임의 시각).
 * 남은 초가 60 이하가 되는 첫 판정에서 한 번만 `wrap_up`, 0 이하이면 `limit_reached`.
 */
export class CallLimitTracker {
  private wrapUpSent = false;

  constructor(readonly remainingAtStartSec: number) {}

  remainingAt(elapsedSec: number): number {
    return Math.max(0, this.remainingAtStartSec - elapsedSec);
  }

  evaluate(elapsedSec: number): LimitAction {
    const remaining = this.remainingAtStartSec - elapsedSec;
    if (remaining <= 0) {
      return 'limit_reached';
    }
    if (remaining <= CALL_WRAP_UP_REMAINING_SEC && !this.wrapUpSent) {
      this.wrapUpSent = true;
      return 'wrap_up';
    }
    return 'none';
  }
}

export async function readUsage(db: Pick<Db, 'get'>, uid: string, date: KstDate): Promise<UsageDaily | null> {
  const data = await db.get(usageDailyDocPath(uid, date));
  return data === null ? null : (UsageDailySchema.parse(data) as UsageDaily);
}

export async function txReadUsage(tx: DbTransaction, uid: string, date: KstDate): Promise<UsageDaily | null> {
  const data = await tx.get(usageDailyDocPath(uid, date));
  return data === null ? null : (UsageDailySchema.parse(data) as UsageDaily);
}

export interface UsageIncrement {
  uid: string;
  date: KstDate;
  accountKind: AccountKind;
  now: Date;
  callStarts?: number;
  callSecUsed?: number;
  callSecRefunded?: number;
}

/**
 * CallModule 소유 필드(`call_sec_used`·`call_sec_refunded`·`call_starts`)만 늘린다. 문서가 없으면 다른 모듈 필드를 0으로 둔 새 문서를 만든다.
 * `existing`은 같은 트랜잭션에서 먼저 읽은 값이어야 한다(모든 읽기 뒤에 쓴다).
 */
export function txIncrementCallUsage(tx: DbTransaction, existing: UsageDaily | null, inc: UsageIncrement): void {
  const path = usageDailyDocPath(inc.uid, inc.date);
  const updatedAt = Timestamp.fromDate(inc.now);
  const starts = inc.callStarts ?? 0;
  const used = inc.callSecUsed ?? 0;
  const refunded = inc.callSecRefunded ?? 0;
  if (existing === null) {
    const doc: UsageDaily = {
      uid: inc.uid,
      date: inc.date,
      account_kind: inc.accountKind,
      call_sec_used: used,
      call_sec_refunded: refunded,
      call_starts: starts,
      lecture_success: 0,
      tts_sec_success: 0,
      tts_sec_failed: 0,
      coach_msgs: 0,
      coach_cost_usd: 0,
      cap_429_count: 0,
      updated_at: updatedAt,
    };
    txCreateValidated(tx, UsageDailySchema, path, doc);
    return;
  }
  const patch = {
    call_sec_used: existing.call_sec_used + used,
    call_sec_refunded: existing.call_sec_refunded + refunded,
    call_starts: existing.call_starts + starts,
    updated_at: updatedAt,
  };
  assertOwnedKeys(patch, USAGE_CALL_FIELDS);
  txUpdateValidated(tx, UsageDailySchema, path, patch);
}
