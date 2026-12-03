import type { KstDate } from '../../../shared/types/common.js';
import { kstAt, kstDate } from '../../lib/kstDate.js';
import { isKstDateString } from '../../lib/schema/common.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 기본 기간: `to`(기본 오늘 KST)까지 7일. */
export const DEFAULT_PERIOD_DAYS = 7;
/** 한 번에 볼 수 있는 최대 기간(읽기 비용 상한). */
export const MAX_PERIOD_DAYS = 92;

export interface MetricsPeriod {
  from: KstDate;
  to: KstDate;
  /** 요청 시점의 KST 날짜(D1·D7 관찰 창, 접속률 해석에 쓴다). */
  today: KstDate;
}

/** KST 날짜에 n일을 더한다(KST는 서머타임이 없어 24시간 단위 덧셈이 벽시계와 같다). */
export function addDays(date: KstDate, days: number): KstDate {
  return kstDate(new Date(kstAt(date, '00:00').getTime() + days * DAY_MS));
}

/** `from`부터 `to`까지의 날 수(양끝 포함). `to < from`이면 0. */
export function daysInclusive(from: KstDate, to: KstDate): number {
  if (to < from) return 0;
  return Math.round((kstAt(to, '00:00').getTime() - kstAt(from, '00:00').getTime()) / DAY_MS) + 1;
}

/** 그 KST 날짜 00:00의 시각. */
export function startOfKstDay(date: KstDate): Date {
  return kstAt(date, '00:00');
}

export function inRange(date: KstDate, from: KstDate, to: KstDate): boolean {
  return date >= from && date <= to;
}

export class MetricsPeriodError extends Error {
  readonly code = 'VALIDATION_FAILED';
  constructor(reason: string) {
    super(`invalid metrics period: ${reason}`);
    this.name = 'MetricsPeriodError';
  }
}

/**
 * `?from=&to=` 해석. 둘 다 선택: `to` 기본은 오늘(KST), `from` 기본은 `to`-6일.
 * 형식이 틀렸거나 `from > to`거나 기간이 92일을 넘으면 MetricsPeriodError.
 */
export function resolvePeriod(query: { from?: string; to?: string }, now: Date): MetricsPeriod {
  const today = kstDate(now);
  for (const value of [query.from, query.to]) {
    if (value !== undefined && !isKstDateString(value)) throw new MetricsPeriodError('date format');
  }
  const to = query.to ?? today;
  const from = query.from ?? addDays(to, -(DEFAULT_PERIOD_DAYS - 1));
  if (from > to) throw new MetricsPeriodError('from after to');
  if (daysInclusive(from, to) > MAX_PERIOD_DAYS) throw new MetricsPeriodError('period too long');
  return { from, to, today };
}
