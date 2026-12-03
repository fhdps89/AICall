import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { AccountSchema } from '../../lib/schema/index.js';
import type { Account } from '../../../shared/types/entities.js';
import { accountDocPath } from './paths.js';

type SeenPatch = OwnedPatch<Account, 'last_seen_date'>;

/**
 * API-08: last_seen_date는 KST 하루 1회만 갱신한다. 오늘 값이면 쓰지 않는다(0건), 아니면 1건.
 * 날짜 경계는 kstDate(now)의 KST 00:00이다. 쓰기를 했으면 true.
 * 읽기와 조건부 쓰기를 한 트랜잭션에 묶어(읽기 1 + 쓰기 0~1) 동시에 들어온 첫 호출 두 개가 둘 다 쓰지 못하게 한다.
 * 호출자가 미리 읽은 계정은 쓰지 않는다(미들웨어가 읽은 값은 트랜잭션 밖이라 낡았을 수 있다).
 */
export async function markSeenToday(db: Db, clock: Clock, uid: string): Promise<boolean> {
  const today = kstDate(clock.now());
  return db.runTransaction(async (tx) => {
    const current = await tx.get(accountDocPath(uid));
    if (current === null || current.last_seen_date === today) {
      return false;
    }
    const patch: SeenPatch = { last_seen_date: today };
    assertOwnedKeys(patch, ['last_seen_date']);
    txUpdateValidated(tx, AccountSchema, accountDocPath(uid), patch);
    return true;
  });
}
