import { Router } from 'express';
import { z } from 'zod';
import type { MetricsResponse } from '../../shared/types/api.js';
import { getMetrics, isMetricsAdmin } from '../modules/metrics/metrics.js';
import { MetricsPeriodError } from '../modules/metrics/period.js';
import { requestDb, sessionOf } from './context.js';
import type { AppDeps } from './deps.js';
import { ApiHttpError, validationFailed, wrap } from './errors.js';

const PeriodQuery = z.object({ from: z.string().optional(), to: z.string().optional() }).strict();

/**
 * 지표 API(S3-3). 세션·CSRF·계정 로더 뒤 /api 아래로 마운트한다.
 *  - API-21 `GET /metrics?from=&to=` → `MetricsResponse`. 읽기 전용(쓰기 0, 컬렉션 그룹 질의 0).
 *  - 열람은 `ONCALL_V2_METRICS_ADMIN_EMAILS`에 있는 세션 이메일만. 환경변수가 없거나 이메일이 다르면 403.
 *    §3.3 닫힌 오류 코드에 「권한 없음」 전용 코드가 없어 허용 명단 밖을 뜻하는 `NOT_INVITED`를 쓴다.
 *  - 권한 검사는 원천 문서를 읽기 전에 한다(미인가 요청은 지표 원천을 읽지 않는다).
 */
export function createMetricsRouter(deps: Pick<AppDeps, 'db' | 'clock' | 'metricsAdminEmails'>): Router {
  const router = Router();
  router.get(
    '/metrics',
    wrap(async (req, res) => {
      if (!isMetricsAdmin(deps.metricsAdminEmails, sessionOf(res).email)) {
        throw new ApiHttpError(403, 'NOT_INVITED', '지표를 볼 권한이 없습니다.');
      }
      const query = PeriodQuery.safeParse(req.query);
      if (!query.success) throw validationFailed();
      try {
        const body = await getMetrics(requestDb(res, deps.db), deps.clock, {
          ...(query.data.from !== undefined ? { from: query.data.from } : {}),
          ...(query.data.to !== undefined ? { to: query.data.to } : {}),
        });
        res.status(200).set('Cache-Control', 'private, no-store').json(body satisfies MetricsResponse);
      } catch (error) {
        if (error instanceof MetricsPeriodError) throw validationFailed('기간이 올바르지 않습니다.');
        throw error;
      }
    }),
  );
  return router;
}
