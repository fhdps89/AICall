import { Timestamp } from 'firebase-admin/firestore';
import type { Account, CallSession, LectureJob, Mistake, UsageDaily } from '../../../shared/types/entities.js';
import type { KstDate } from '../../../shared/types/common.js';
import type { Db } from '../../lib/firestore.js';
import { AccountSchema, CallSessionSchema, LectureJobSchema, MistakeSchema, UsageDailySchema } from '../../lib/schema/index.js';
import { ACCOUNTS_COLLECTION } from '../account/paths.js';
import { callsCollectionPath, mistakesCollectionPath } from '../call/paths.js';
import { addDays, inRange, startOfKstDay, type MetricsPeriod } from './period.js';

/** 최상위 컬렉션(직계 문서만 읽는다. 컬렉션 그룹 질의는 쓰지 않는다). */
export const LECTURE_JOBS_COLLECTION = 'lecture_jobs';
export const USAGE_DAILY_COLLECTION = 'usage_daily';

/**
 * 지표가 읽는 원천 문서. 모두 `real` 계정 것만 담는다(test 계정 기록은 여기에 들어오지 않는다).
 * 지표 모듈은 읽기 전용이고 소유 필드가 없다: 이 묶음은 응답을 만든 뒤 버린다.
 */
export interface MetricsSources {
  accounts: Account[];
  /** `started_at`이 `loadFrom` 00:00(KST) 이후인 통화. 위쪽 경계는 계산하는 쪽이 거른다(D7 관찰 창이 `to` 뒤로 넘어간다). */
  calls: CallSession[];
  /** real 계정의 실수 전부(상태 이력 `recent_events`로 기간 안 상태를 되짚는다). */
  mistakes: Mistake[];
  /** `date`가 [from, to]인 강의 작업. */
  lectureJobs: LectureJob[];
  /** `date`가 [from, to]인 일일 사용량(코치 원가). */
  usage: UsageDaily[];
}

/** 읽기 시작 날짜: 기간 시작과 「지난 7일」 창(재발률·주간 통화 수) 시작 가운데 이른 쪽. */
export function loadFromDate(period: MetricsPeriod): KstDate {
  const weekFrom = addDays(period.to, -6);
  return weekFrom < period.from ? weekFrom : period.from;
}

/**
 * 원천 문서를 읽는다. 질의는 모두 컬렉션 하나 + 필드 하나 조건(단일 필드 자동 인덱스)이다.
 *  - `accounts`(kind == 'real')
 *  - 계정마다 `accounts/{uid}/calls`(started_at >= 읽기 시작), `accounts/{uid}/mistakes`(전부)
 *  - `lecture_jobs`·`usage_daily`(date >= from), 메모리에서 `to`와 real uid로 거른다.
 * 쓰기는 하지 않는다.
 */
export async function loadMetricsSources(db: Db, period: MetricsPeriod): Promise<MetricsSources> {
  const accountDocs = await db.list(ACCOUNTS_COLLECTION, { field: 'kind', op: '==', value: 'real' });
  const accounts = accountDocs
    .map((doc) => AccountSchema.parse(doc.data) as Account)
    .filter((account) => account.kind === 'real');
  const realUids = new Set(accounts.map((account) => account.uid));
  const loadFrom = Timestamp.fromDate(startOfKstDay(loadFromDate(period)));

  const calls: CallSession[] = [];
  const mistakes: Mistake[] = [];
  for (const account of accounts) {
    const callDocs = await db.list(callsCollectionPath(account.uid), { field: 'started_at', op: '>=', value: loadFrom });
    for (const doc of callDocs) {
      const call = CallSessionSchema.parse(doc.data) as CallSession;
      // 계정 종류와 통화 문서의 종류가 둘 다 real일 때만 쓴다(test 통화가 섞이지 않게 이중으로 거른다).
      if (call.account_kind === 'real' && call.uid === account.uid) calls.push(call);
    }
    for (const doc of await db.list(mistakesCollectionPath(account.uid))) {
      const mistake = MistakeSchema.parse(doc.data) as Mistake;
      if (mistake.uid === account.uid) mistakes.push(mistake);
    }
  }

  const lectureJobs = (await db.list(LECTURE_JOBS_COLLECTION, { field: 'date', op: '>=', value: period.from }))
    .map((doc) => LectureJobSchema.parse(doc.data) as LectureJob)
    .filter((job) => realUids.has(job.uid) && inRange(job.date, period.from, period.to));
  const usage = (await db.list(USAGE_DAILY_COLLECTION, { field: 'date', op: '>=', value: period.from }))
    .map((doc) => UsageDailySchema.parse(doc.data) as UsageDaily)
    .filter((row) => row.account_kind === 'real' && realUids.has(row.uid) && inRange(row.date, period.from, period.to));

  return { accounts, calls, mistakes, lectureJobs, usage };
}
