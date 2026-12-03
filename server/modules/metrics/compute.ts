import type { KstDate } from '../../../shared/types/common.js';
import type { MetricsResponse } from '../../../shared/types/api.js';
import type { CallSession, Mistake, MistakeStatus } from '../../../shared/types/entities.js';
import { kstDate } from '../../lib/kstDate.js';
import { addDays, daysInclusive, inRange, startOfKstDay, type MetricsPeriod } from './period.js';
import type { MetricsSources } from './sources.js';

/**
 * 8대 지표(설계서 §11, 업무지시서 S3-3). 열람률은 S5-1이라 여기 없다.
 * 평균 통화 시간은 정상·비정상 두 행, D1·D7은 두 행이라 행은 10개다.
 */
export const METRIC_NAMES = [
  'correction_rate_stage1',
  'same_mistake_recurrence_rate',
  'd1_retention',
  'd7_retention',
  'access_rate',
  'avg_call_sec_qualified',
  'avg_call_sec_unqualified',
  'daily_cost_per_user_usd',
  'weekly_calls_per_active_user',
  'cost_per_qualified_minute_usd',
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];
export type MetricRow = MetricsResponse['rows'][number] & { metric: MetricName };

/** 분모가 0이면 0으로 나누지 않고 null. */
export function ratio(metric: MetricName, numerator: number, denominator: number): MetricRow {
  return { metric, value: denominator === 0 ? null : numerator / denominator, numerator, denominator };
}

/** 통화의 귀속 날짜: `started_at`의 KST 날짜. 자정을 넘긴 통화도 시작한 날에 센다(usage_daily와 같은 규칙). */
export function callDate(call: Pick<CallSession, 'started_at'>): KstDate {
  return kstDate(call.started_at.toDate());
}

/** 실제로 걸린 통화(재방문·활성 사용자 판단용). 연결 전 상태와 연결 실패는 빼고, 끊긴 통화는 넣는다. */
export function isPlacedCall(call: Pick<CallSession, 'status'>): boolean {
  return call.status !== 'created' && call.status !== 'connecting' && call.status !== 'failed';
}

/** 정상 통화: 복기가 `qualified=true`로 판정한 통화(3분 이상 + 정상 종료). 비정상·3분 미만은 교정률·재발률에서 뺀다. */
export function isNormalCall(call: Pick<CallSession, 'qualified' | 'duration_sec'>): boolean {
  return call.qualified === true && call.duration_sec !== null && call.duration_sec >= 180;
}

/** 통화 원가: 복기까지 끝났으면 `cost_usd`(Live + STT + 복기), 아직이면 `live_cost_usd`. */
export function callCostUsd(call: Pick<CallSession, 'cost_usd' | 'live_cost_usd'>): number {
  return call.cost_usd ?? call.live_cost_usd;
}

const key = (uid: string, id: string): string => `${uid}/${id}`;

/**
 * 1차 교정률. 분자는 「서버가 실제로 졸업시킨 수」다: 그 통화의 `call_id`로 남은 `retrieval_stage1_pass` 실수 이벤트.
 * `retrieval_results.outcome='self_correct'`는 LLM 원시값이라 분자로 쓰지 않는다
 * (앵무새 차단·stage≠1·VERBATIM 증거 없음으로 서버가 막아도 원시값은 남는다, S3-2).
 * 분모는 정상 통화의 `retrieval_results` 가운데 `not_elicited`가 아니고, 그 사용자의 실수 문서로 확인되는 항목이다
 * (물어본 표현(`AskedPhrase`)·알 수 없는 id는 실수가 아니므로 뺀다). 같은 통화 안 같은 실수는 한 번만 센다.
 */
export function correctionRate(sources: MetricsSources, period: MetricsPeriod): MetricRow {
  const mistakes = new Map(sources.mistakes.map((mistake) => [key(mistake.uid, mistake.mistake_id), mistake]));
  let numerator = 0;
  let denominator = 0;
  for (const call of sources.calls) {
    if (!isNormalCall(call) || !inRange(callDate(call), period.from, period.to)) continue;
    const seen = new Set<string>();
    for (const result of call.retrieval_results) {
      if (result.outcome === 'not_elicited' || seen.has(result.mistake_id)) continue;
      const mistake = mistakes.get(key(call.uid, result.mistake_id));
      if (!mistake) continue;
      seen.add(result.mistake_id);
      denominator += 1;
      const graduatedByServer = mistake.recent_events.some(
        (event) => event.trigger === 'retrieval_stage1_pass' && event.call_id === call.call_id && event.to === 'graduated',
      );
      if (graduatedByServer) numerator += 1;
    }
  }
  return ratio('correction_rate_stage1', numerator, denominator);
}

const TRACKED: ReadonlySet<MistakeStatus> = new Set(['due_call', 'graduated']);

/** 창 [start, end) 동안 실수가 가졌던 상태들. 이력(`recent_events`, 최근 20건)으로 되짚는다. */
export function statusesDuring(mistake: Mistake, startMs: number, endMs: number): Set<MistakeStatus> {
  const statuses = new Set<MistakeStatus>();
  if (mistake.created_at.toMillis() >= endMs) return statuses;
  const events = [...mistake.recent_events].sort((a, b) => a.at.toMillis() - b.at.toMillis());
  const before = events.filter((event) => event.at.toMillis() < startMs);
  const within = events.filter((event) => event.at.toMillis() >= startMs && event.at.toMillis() < endMs);
  const last = before.at(-1);
  if (last) {
    statuses.add(last.to);
  } else if (within[0]?.from) {
    statuses.add(within[0].from);
  } else if (events.length === 0) {
    statuses.add(mistake.status);
  } else if (within.length === 0) {
    // 창 뒤의 이벤트만 있다: 창 동안의 상태는 그 첫 이벤트의 출발 상태다.
    const firstAfter = events[0];
    if (firstAfter?.from) statuses.add(firstAfter.from);
  }
  for (const event of within) statuses.add(event.to);
  return statuses;
}

/**
 * 같은 실수 재발률. 창은 `to`까지 지난 7일이다.
 * 분모: 창 동안 한 번이라도 `due_call`·`graduated`였던 실수. 분자: 그 가운데 창 안의 정상 통화에서
 * `due_call`·`graduated` 상태로 재발(`review_repeat`)한 실수.
 */
export function recurrenceRate(sources: MetricsSources, period: MetricsPeriod): MetricRow {
  const weekFrom = addDays(period.to, -6);
  const startMs = startOfKstDay(weekFrom).getTime();
  const endMs = startOfKstDay(addDays(period.to, 1)).getTime();
  const calls = new Map(sources.calls.map((call) => [key(call.uid, call.call_id), call]));
  let numerator = 0;
  let denominator = 0;
  for (const mistake of sources.mistakes) {
    const statuses = statusesDuring(mistake, startMs, endMs);
    if (![...statuses].some((status) => TRACKED.has(status))) continue;
    denominator += 1;
    const recurred = mistake.recent_events.some((event) => {
      const at = event.at.toMillis();
      if (event.trigger !== 'review_repeat' || at < startMs || at >= endMs || event.from === null || !TRACKED.has(event.from)) return false;
      const call = event.call_id === null ? undefined : calls.get(key(mistake.uid, event.call_id));
      return call !== undefined && isNormalCall(call);
    });
    if (recurred) numerator += 1;
  }
  return ratio('same_mistake_recurrence_rate', numerator, denominator);
}

/**
 * D1·D7 재방문율(가입 코호트). 코호트: 가입일(`created_at`의 KST 날짜)이 [from, to]인 real 계정.
 * D1: 가입 다음 날 통화했는가. D7: 가입 다음 날부터 7일 안에 통화했는가. 가입 당일 통화는 재방문이 아니다.
 * 관찰 창이 아직 시작되지 않은 사람(D1은 가입 다음 날 > 오늘, D7도 같다)은 분모에서 뺀다. 창이 진행 중이면 넣는다.
 */
export function retention(sources: MetricsSources, period: MetricsPeriod): [MetricRow, MetricRow] {
  const callDays = new Map<string, Set<KstDate>>();
  for (const call of sources.calls) {
    if (!isPlacedCall(call)) continue;
    const days = callDays.get(call.uid) ?? new Set<KstDate>();
    days.add(callDate(call));
    callDays.set(call.uid, days);
  }
  let d1Num = 0;
  let d1Den = 0;
  let d7Num = 0;
  let d7Den = 0;
  for (const account of sources.accounts) {
    const signup = kstDate(account.created_at.toDate());
    if (!inRange(signup, period.from, period.to)) continue;
    const next = addDays(signup, 1);
    if (next > period.today) continue;
    const days = callDays.get(account.uid) ?? new Set<KstDate>();
    d1Den += 1;
    if (days.has(next)) d1Num += 1;
    d7Den += 1;
    if ([1, 2, 3, 4, 5, 6, 7].some((offset) => days.has(addDays(signup, offset)))) d7Num += 1;
  }
  return [ratio('d1_retention', d1Num, d1Den), ratio('d7_retention', d7Num, d7Den)];
}

/**
 * 접속률: `to` 날에 홈에 들어온 real 사용자 수(`last_seen_date == to`) / 그날 활성 real 계정 수(가입일 ≤ to, status active).
 * `last_seen_date`는 마지막 접속일 하나만 남으므로 `to`가 오늘일 때 정확하고, 지난 날짜면 그 뒤에 다시 들어온 사람이 빠진다.
 */
export function accessRate(sources: MetricsSources, period: MetricsPeriod): MetricRow {
  const active = sources.accounts.filter((account) => account.status === 'active' && kstDate(account.created_at.toDate()) <= period.to);
  const seen = active.filter((account) => account.last_seen_date === period.to);
  return ratio('access_rate', seen.length, active.length);
}

/** 평균 통화 시간(초). 복기가 끝난(`qualified`가 정해진) 통화만, 정상과 비정상을 따로 낸다. */
export function averageCallSeconds(sources: MetricsSources, period: MetricsPeriod): [MetricRow, MetricRow] {
  let qSum = 0;
  let qCount = 0;
  let uSum = 0;
  let uCount = 0;
  for (const call of sources.calls) {
    if (call.qualified === null || call.duration_sec === null || !inRange(callDate(call), period.from, period.to)) continue;
    if (call.qualified) {
      qSum += call.duration_sec;
      qCount += 1;
    } else {
      uSum += call.duration_sec;
      uCount += 1;
    }
  }
  return [ratio('avg_call_sec_qualified', qSum, qCount), ratio('avg_call_sec_unqualified', uSum, uCount)];
}

function callCostInPeriod(sources: MetricsSources, period: MetricsPeriod): number {
  return sources.calls.filter((call) => inRange(callDate(call), period.from, period.to)).reduce((sum, call) => sum + callCostUsd(call), 0);
}

function lectureCost(sources: MetricsSources): number {
  return sources.lectureJobs.reduce((sum, job) => sum + job.cost_usd, 0);
}

/**
 * 1인 일 평균 비용(USD): (통화 + 복기 + 강의 + 코치 원가) / 사용자·일 수.
 * 통화 `cost_usd`에 Live·STT·복기가 들어 있다. 강의는 `LectureJob.cost_usd`, 코치는 `UsageDaily.coach_cost_usd`.
 * 분모는 활성(status active) real 계정마다 기간 안에서 가입일 이후 날 수를 더한 값(가입 당일 포함).
 */
export function dailyCostPerUser(sources: MetricsSources, period: MetricsPeriod): MetricRow {
  const coach = sources.usage.reduce((sum, row) => sum + row.coach_cost_usd, 0);
  const total = callCostInPeriod(sources, period) + lectureCost(sources) + coach;
  let userDays = 0;
  for (const account of sources.accounts) {
    if (account.status !== 'active') continue;
    const signup = kstDate(account.created_at.toDate());
    userDays += daysInclusive(signup > period.from ? signup : period.from, period.to);
  }
  return ratio('daily_cost_per_user_usd', total, userDays);
}

/** 주간 통화 수: `to`까지 지난 7일의 정상 통화 수 / 그 7일에 통화를 건 real 사용자 수. */
export function weeklyCallsPerActiveUser(sources: MetricsSources, period: MetricsPeriod): MetricRow {
  const weekFrom = addDays(period.to, -6);
  const inWeek = sources.calls.filter((call) => inRange(callDate(call), weekFrom, period.to));
  const normal = inWeek.filter(isNormalCall).length;
  const active = new Set(inWeek.filter(isPlacedCall).map((call) => call.uid)).size;
  return ratio('weekly_calls_per_active_user', normal, active);
}

/** 분당 원가(USD): 기간 총 원가(통화 `cost_usd` + 강의 `cost_usd`) / 기간 정상 통화 분. */
export function costPerQualifiedMinute(sources: MetricsSources, period: MetricsPeriod): MetricRow {
  const total = callCostInPeriod(sources, period) + lectureCost(sources);
  const minutes = sources.calls
    .filter((call) => isNormalCall(call) && inRange(callDate(call), period.from, period.to))
    .reduce((sum, call) => sum + (call.duration_sec ?? 0) / 60, 0);
  return ratio('cost_per_qualified_minute_usd', total, minutes);
}

/** 원천 문서 묶음에서 지표 행 10개를 만든다(순수 함수). */
export function computeMetricRows(sources: MetricsSources, period: MetricsPeriod): MetricRow[] {
  const [d1, d7] = retention(sources, period);
  const [qualified, unqualified] = averageCallSeconds(sources, period);
  return [
    correctionRate(sources, period),
    recurrenceRate(sources, period),
    d1,
    d7,
    accessRate(sources, period),
    qualified,
    unqualified,
    dailyCostPerUser(sources, period),
    weeklyCallsPerActiveUser(sources, period),
    costPerQualifiedMinute(sources, period),
  ];
}
