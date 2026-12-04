import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { Account, CallSession, LectureJob, UsageDaily } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { GLOBAL_DAILY_COST_ALERT_USD } from '../../config/caps.js';
import { raiseOpsAlert } from '../../internal/opsAlerts.js';
import type { Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { AccountSchema, CallSessionSchema, LectureJobSchema } from '../../lib/schema/index.js';
import { log, type LogOptions } from '../../logger.js';
import { ACCOUNTS_COLLECTION } from '../account/paths.js';
import { readUsage } from '../call/dailyLimit.js';
import { callsCollectionPath } from '../call/paths.js';
import { lectureJobDocPath } from '../lecture/paths.js';
import { callCostUsd } from '../metrics/compute.js';
import { addDays, startOfKstDay } from '../metrics/period.js';

/**
 * 하루 원가와 `COST_CAP` 경보(S5-3, E-20, TG 4512 7-3). 읽기만 하고 차단은 하지 않는다(새 통화·강의 생성은 계속 200).
 * 한 날짜의 원가 = 그 종류 활성 계정마다
 *   그날(KST, `started_at` 기준 시작일 귀속) 통화 `CallSession.cost_usd`(복기 전이면 `live_cost_usd`, 실패·재연결 통화 포함)
 *   + 그날 `LectureJob.cost_usd` + 그날 `usage_daily.coach_cost_usd`.
 * `COST_CAP`은 real 합계만 본다(test 계정 원가는 넣지 않는다).
 */

/** 부동소수 오차로 경계($25.00)를 넘지 않게 마이크로달러에서 반올림한다. */
export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export interface DailyCostSources {
  date: KstDate;
  accounts: Account[];
  /** 그날 시작한 통화(시작일 귀속). */
  calls: CallSession[];
  lectureJobs: LectureJob[];
  usage: UsageDaily[];
}

export interface DailyCostBreakdown {
  calls_usd: number;
  lectures_usd: number;
  coach_usd: number;
  total_usd: number;
}

const finiteNonNegative = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * 한 날짜·한 종류의 원천 문서를 읽는다(쓰기 0). 계정 질의 1번 + 계정마다 통화 범위 질의 1번·잡 1건·사용량 1건(계정은 11개 안팎).
 * 계정 종류와 문서의 `account_kind`가 둘 다 맞을 때만 쓴다(test 기록이 섞이지 않게 이중으로 거른다).
 */
export async function loadDailyCostSources(db: Db, date: KstDate, kind: AccountKind = 'real'): Promise<DailyCostSources> {
  const accounts = (await db.list(ACCOUNTS_COLLECTION, { field: 'kind', op: '==', value: kind }))
    .map((doc) => AccountSchema.parse(doc.data) as Account)
    .filter((account) => account.kind === kind && account.status === 'active');
  const from = Timestamp.fromDate(startOfKstDay(date));
  const untilMs = startOfKstDay(addDays(date, 1)).getTime();
  const calls: CallSession[] = [];
  const lectureJobs: LectureJob[] = [];
  const usage: UsageDaily[] = [];
  for (const account of accounts) {
    for (const doc of await db.list(callsCollectionPath(account.uid), { field: 'started_at', op: '>=', value: from })) {
      const call = CallSessionSchema.parse(doc.data) as CallSession;
      if (call.uid !== account.uid || call.account_kind !== kind) continue;
      if (call.started_at.toMillis() >= untilMs) continue;
      calls.push(call);
    }
    const job = await db.get(lectureJobDocPath(account.uid, date));
    if (job !== null) {
      const parsed = LectureJobSchema.parse(job) as LectureJob;
      if (parsed.uid === account.uid && parsed.date === date) lectureJobs.push(parsed);
    }
    const row = await readUsage(db, account.uid, date);
    if (row !== null && row.account_kind === kind) usage.push(row);
  }
  return { date, accounts, calls, lectureJobs, usage };
}

/** 원천 문서 → 원가 합계(순수 함수). */
export function dailyCostOf(sources: Pick<DailyCostSources, 'calls' | 'lectureJobs' | 'usage'>): DailyCostBreakdown {
  const calls = sources.calls.reduce((sum, call) => sum + finiteNonNegative(callCostUsd(call)), 0);
  const lectures = sources.lectureJobs.reduce((sum, job) => sum + finiteNonNegative(job.cost_usd), 0);
  const coach = sources.usage.reduce((sum, row) => sum + finiteNonNegative(row.coach_cost_usd), 0);
  return {
    calls_usd: roundUsd(calls),
    lectures_usd: roundUsd(lectures),
    coach_usd: roundUsd(coach),
    total_usd: roundUsd(calls + lectures + coach),
  };
}

/** 경보 판정: 초과만(`$25.00`은 경보 없음, `$25.01`은 경보). */
export function overCostCap(totalUsd: number): boolean {
  return roundUsd(totalUsd) > GLOBAL_DAILY_COST_ALERT_USD;
}

export interface CostCapResult {
  date: KstDate;
  total_usd: number;
  /** 이번 실행이 경보 문서를 새로 만들었는가(이미 있으면 false, 날짜당 1건). */
  alerted: boolean;
}

/**
 * `reviews/run` 끝에서 부른다. 오늘(KST) real 원가가 $25를 넘으면 `ops_alerts/{date}_COST_CAP` 1건(이미 있으면 쓰기 0).
 * 차단·플래그는 남기지 않는다. 상세에는 금액만 싣는다(uid·이메일 없음).
 */
export async function checkDailyCostCap(deps: { db: Db; clock: Clock; sink?: LogOptions['sink'] }): Promise<CostCapResult> {
  const date = kstDate(deps.clock.now());
  const cost = dailyCostOf(await loadDailyCostSources(deps.db, date, 'real'));
  let alerted = false;
  if (overCostCap(cost.total_usd)) {
    const detail = `real daily cost ${cost.total_usd.toFixed(2)} USD over ${GLOBAL_DAILY_COST_ALERT_USD} USD`;
    alerted = (await raiseOpsAlert(deps.db, deps.clock, 'COST_CAP', 'real', detail)).created;
  }
  log(
    { stage: 'cost_cap_check', status: 'ok', account_kind: 'real', cost_usd: cost.total_usd, extra: { over: overCostCap(cost.total_usd), alerted } },
    { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) },
  );
  return { date, total_usd: cost.total_usd, alerted };
}
