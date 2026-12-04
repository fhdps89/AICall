import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { UsageDaily } from '../../../shared/types/entities.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type DbTransaction } from '../../lib/firestore.js';
import { UsageDailySchema } from '../../lib/schema/index.js';
import { usageDailyDocPath } from '../call/paths.js';

/** UsageDaily에서 PlanModule이 쓰는 필드(§2.4)와 공통 `updated_at`. */
export const USAGE_COACH_FIELDS = ['coach_msgs', 'coach_cost_usd', 'updated_at'] as const;

export interface CoachUsageIncrement {
  uid: string;
  date: KstDate;
  accountKind: AccountKind;
  now: Date;
  coachMsgs?: number;
  coachCostUsd?: number;
}

/**
 * 코치 사용량 증가(S5-3: 상한 카운터 연결만, 코치 기능 자체는 S5b-1). 문서가 없으면 다른 모듈 필드를 0으로 둔 새 문서를 만든다.
 * `existing`은 같은 트랜잭션에서 먼저 읽은 값이어야 한다(모든 읽기 뒤에 쓴다).
 */
export function txIncrementCoachUsage(tx: DbTransaction, existing: UsageDaily | null, inc: CoachUsageIncrement): UsageDaily {
  const path = usageDailyDocPath(inc.uid, inc.date);
  const updatedAt = Timestamp.fromDate(inc.now);
  const msgs = inc.coachMsgs ?? 0;
  const cost = Math.max(0, Number.isFinite(inc.coachCostUsd) ? (inc.coachCostUsd as number) : 0);
  if (existing === null) {
    const doc: UsageDaily = {
      uid: inc.uid,
      date: inc.date,
      account_kind: inc.accountKind,
      call_sec_used: 0,
      call_sec_refunded: 0,
      call_starts: 0,
      lecture_success: 0,
      tts_sec_success: 0,
      tts_sec_failed: 0,
      coach_msgs: msgs,
      coach_cost_usd: cost,
      cap_429_count: 0,
      updated_at: updatedAt,
    };
    txCreateValidated(tx, UsageDailySchema, path, doc);
    return doc;
  }
  const patch = { coach_msgs: existing.coach_msgs + msgs, coach_cost_usd: existing.coach_cost_usd + cost, updated_at: updatedAt };
  assertOwnedKeys(patch, USAGE_COACH_FIELDS);
  txUpdateValidated(tx, UsageDailySchema, path, patch);
  return { ...existing, ...patch };
}
