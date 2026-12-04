import type { Account } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import type { Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import type { LogOptions } from '../../logger.js';
import { txReadUsage } from '../call/dailyLimit.js';
import { txIncrementCoachUsage } from '../plan/coachUsage.js';
import { capBucketOf } from './buckets.js';
import { noteCap429 } from './cap429.js';
import { CapExceededError } from './errors.js';
import { coachMessageCap } from './limits.js';

/**
 * 코치 메시지 상한 연결(S5-3). 코치 API(`POST /api/coach/chat`, S5b-1)가 LLM을 부르기 전에 한 번 부른다.
 * 한 트랜잭션에서 오늘 `coach_msgs`를 읽어 40건([제안치])이면 429 `CAP_COACH`(건수 기록), 아니면 +1(PlanModule 함수)한다.
 * 같은 순간 두 메시지가 와도 트랜잭션 재시도로 41번째는 통과하지 못한다.
 */
export async function admitCoachMessage(
  deps: { db: Db; clock: Clock; sink?: LogOptions['sink'] },
  account: Pick<Account, 'uid' | 'kind'>,
): Promise<void> {
  const now = deps.clock.now();
  const date = kstDate(now);
  const bucket = capBucketOf(account.kind);
  try {
    await deps.db.runTransaction(async (tx) => {
      const usage = await txReadUsage(tx, account.uid, date);
      const cap = coachMessageCap(bucket, usage);
      if (cap !== null) throw new CapExceededError(cap);
      txIncrementCoachUsage(tx, usage, { uid: account.uid, date, accountKind: account.kind, now, coachMsgs: 1 });
    });
  } catch (error) {
    if (error instanceof CapExceededError) {
      await noteCap429(deps.db, deps.clock, { uid: account.uid, accountKind: account.kind, date, code: error.code }, deps.sink);
    }
    throw error;
  }
}
