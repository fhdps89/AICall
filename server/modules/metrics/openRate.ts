import { Timestamp } from 'firebase-admin/firestore';
import type { KstDate } from '../../../shared/types/common.js';
import type { Db } from '../../lib/firestore.js';
import { kstAt } from '../../lib/kstDate.js';
import { ACCOUNTS_COLLECTION } from '../account/paths.js';
import { lectureDocPath } from '../lecture/paths.js';
import { addDays } from './period.js';

export interface OpenRateResult {
  date: KstDate;
  /** 그날 발송 성공자(`delivered_at`이 그날 안) 가운데 그날 KST 00:00~24:00 안에 `opened_at`이 있는 수. */
  numerator: number;
  /** 그날 발송 성공 수. */
  denominator: number;
  /** 0~100(%). 분모가 0이면 null(0으로 나누지 않는다). */
  rate_pct: number | null;
  /** 발송 성공 없이 그날 강의를 연 수(분자·분모 밖, 따로 낸다). */
  unsent_open_count: number;
}

const millisOf = (value: unknown): number | null => (value instanceof Timestamp ? value.toMillis() : null);

/**
 * 공식 열람률(S5-1, TG 4512 1-2). real 계정만 센다(test 제외). 읽기만 한다(계정 목록 1번 + 계정당 그날 강의 1건).
 *  - 그날 범위는 [그날 00:00 KST, 다음 날 00:00 KST): 23:59:59 열람은 넣고 다음 날 00:00:00 열람은 뺀다.
 *  - 발송 전에 먼저 열었어도(`opened_at < delivered_at`) 그날 안이면 분자에 든다(열람 기록은 발송과 무관하게 첫 시각만 남는다).
 *  - 분자는 늘 분모의 부분집합이라 0~100%를 넘지 않는다.
 */
export async function computeOpenRate(db: Db, date: KstDate): Promise<OpenRateResult> {
  const dayStartMs = kstAt(date, '00:00').getTime();
  const dayEndMs = kstAt(addDays(date, 1), '00:00').getTime();
  const inDay = (ms: number | null): boolean => ms !== null && ms >= dayStartMs && ms < dayEndMs;
  let numerator = 0;
  let denominator = 0;
  let unsentOpenCount = 0;
  for (const account of await db.list(ACCOUNTS_COLLECTION)) {
    if (account.data.kind !== 'real') continue;
    const lecture = await db.get(lectureDocPath(account.id, date));
    if (lecture === null) continue;
    const delivered = inDay(millisOf(lecture.delivered_at));
    const opened = inDay(millisOf(lecture.opened_at));
    if (delivered) {
      denominator += 1;
      if (opened) numerator += 1;
    } else if (opened) {
      unsentOpenCount += 1;
    }
  }
  return {
    date,
    numerator,
    denominator,
    rate_pct: denominator === 0 ? null : (numerator / denominator) * 100,
    unsent_open_count: unsentOpenCount,
  };
}
