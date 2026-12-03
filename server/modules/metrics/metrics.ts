import type { MetricsResponse } from '../../../shared/types/api.js';
import type { Clock } from '../../adapters/clock.js';
import type { Db } from '../../lib/firestore.js';
import { computeMetricRows } from './compute.js';
import { resolvePeriod } from './period.js';
import { loadMetricsSources } from './sources.js';

/**
 * API-21 `GET /api/metrics` 본체. 원천 문서(Account·CallSession·Mistake·LectureJob·UsageDaily)를 읽어 계산만 한다.
 * 쓰기 0, 컬렉션 그룹 질의 0, 지표용 별도 컬렉션 없음. 열람률(S5-1)은 없다.
 */
export async function getMetrics(db: Db, clock: Clock, query: { from?: string; to?: string }): Promise<MetricsResponse> {
  const period = resolvePeriod(query, clock.now());
  const sources = await loadMetricsSources(db, period);
  return { from: period.from, to: period.to, rows: computeMetricRows(sources, period) };
}

/** `ONCALL_V2_METRICS_ADMIN_EMAILS`(쉼표 구분) 목록에 세션 이메일이 있는가. 목록이 비었거나 없으면 항상 false. */
export function isMetricsAdmin(adminEmails: readonly string[] | undefined, email: string | undefined): boolean {
  if (!adminEmails || adminEmails.length === 0 || !email) return false;
  return adminEmails.includes(email.trim().toLowerCase());
}
