import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import type { AppDeps } from '../api/deps.js';
import { ApiHttpError, notFound, wrap } from '../api/errors.js';
import { safeSecretEqual } from '../lib/crypto.js';
import { log } from '../logger.js';
import { INTERNAL_AUTH_FAILURE_LIMIT, InternalAuthFailureTracker } from './authFailures.js';
import { betaInvitesHandler } from './betaInvites.js';
import { deliveriesRunHandler } from './jobs/deliveriesRun.js';
import { mediaRunHandler } from './jobs/mediaRun.js';
import { lecturesRunHandler } from './jobs/lecturesRun.js';
import { preflightHandler } from './jobs/preflight.js';
import { reviewsRunHandler } from './jobs/reviewsRun.js';
import { raiseOpsAlert } from './opsAlerts.js';
import { alertsHandler } from './alerts.js';
import { statusHandler } from './status.js';
import { summaryHandler } from './summary.js';
import { requestDb } from '../api/context.js';
import { markInternalRun } from '../modules/lecture/systemState.js';
import { testAccountsHandler } from './testAccounts.js';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';

type JobHandler = (req: Request, res: Response) => Promise<void>;

/**
 * `/internal/jobs/*` 공통(§5.2): 호출마다 `SystemState.last_internal_run_at`을 갱신하고(폴러 생존 신호), 유지보수 모드면 503 `MAINTENANCE`로 끝낸다.
 * 갱신은 유지보수 중에도 한다(폴러가 살아 있다는 사실은 유지보수와 무관하다).
 */
export function internalJob(deps: AppDeps, handler: JobHandler): JobHandler {
  return async (req, res) => {
    const mark = await markInternalRun(requestDb(res, deps.db), deps.clock);
    if (mark.maintenance) throw new ApiHttpError(503, 'MAINTENANCE', '유지보수 중입니다.');
    await handler(req, res);
  };
}

/**
 * `X-Internal-Secret` 검사 공통 미들웨어(상수 시간 비교). 헤더가 없거나 틀리면 존재 자체를 숨기려고 404로 응답한다.
 * 비밀 값은 응답·로그 어디에도 쓰지 않는다.
 */
export function requireInternalSecret(expected: string, onFailure?: () => Promise<void>): RequestHandler {
  return (req, _res, next) => {
    const provided = req.headers[INTERNAL_SECRET_HEADER];
    if (typeof provided !== 'string' || !safeSecretEqual(provided, expected)) {
      const reject = (): void => next(new ApiHttpError(404, 'NOT_FOUND', '찾을 수 없습니다.'));
      if (!onFailure) {
        reject();
        return;
      }
      // 경보 기록이 실패해도 응답은 같은 404다(존재 여부 미노출).
      onFailure().then(reject, reject);
      return;
    }
    next();
  };
}

/**
 * `/internal` 아래에 마운트한다. 이후 단계의 잡·상태 라우트도 이 검사 뒤에 붙인다.
 * 비밀 검사 → JSON 본문 파싱 순서다. 비밀이 없으면 본문이 깨진 JSON이어도 404(400이면 이 경로가 있다는 단서가 된다).
 */
export function createInternalRouter(deps: AppDeps): Router {
  const router = Router();
  const failures = new InternalAuthFailureTracker();
  // 비밀 실패가 분당 10회를 넘으면 ops_alerts INTERNAL_AUTH_FAILED(날짜당 1건). 응답은 항상 404이고 비밀·헤더 값은 어디에도 쓰지 않는다.
  const onSecretFailure = async (): Promise<void> => {
    if (failures.record(deps.clock.now().getTime()) <= INTERNAL_AUTH_FAILURE_LIMIT) {
      return;
    }
    try {
      await raiseOpsAlert(deps.db, deps.clock, 'INTERNAL_AUTH_FAILED', 'real', 'internal secret failures over 10 per minute');
    } catch {
      log({ stage: 'internal_auth_alert', status: 'error' }, { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) });
    }
  };
  router.use(requireInternalSecret(deps.internalSecret, onSecretFailure));
  router.use(express.json({ limit: '16kb' }));
  router.post('/test-accounts', wrap(testAccountsHandler(deps)));
  router.post('/beta-invites', wrap(betaInvitesHandler(deps)));
  router.post('/jobs/media/run', wrap(internalJob(deps, mediaRunHandler(deps))));
  // API-42: S2-2는 고착 통화 정리만 한다(복기는 S3-1).
  router.post('/jobs/reviews/run', wrap(internalJob(deps, reviewsRunHandler(deps))));
  router.post('/jobs/lectures/run', wrap(internalJob(deps, lecturesRunHandler(deps))));
  // API-41(S4-2): 06:30경 그날 발송 대상 재확인.
  router.post('/jobs/lectures/preflight', wrap(internalJob(deps, preflightHandler(deps))));
  // API-44(S5-1): 07:00~12:00 웹 푸시 발송, 07:15 이후 DELIVERY_MISSED.
  router.post('/jobs/deliveries/run', wrap(internalJob(deps, deliveriesRunHandler(deps))));
  // API-45·46(S4-2): 폴러·독립 감시용 읽기 전용 조회(쓰기 0건).
  router.get('/status', wrap(statusHandler(deps)));
  router.get('/alerts', wrap(alertsHandler(deps)));
  // API-51(S5-3): 일일 요약(통화 수·상한 429 건수·구독 없음·인출 누락·원가). 읽기 전용.
  router.get('/summary', wrap(summaryHandler(deps)));
  // 비밀이 맞아도 없는 경로는 같은 형식의 404.
  router.use((_req, _res, next) => next(notFound()));
  return router;
}

