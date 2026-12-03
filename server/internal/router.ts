import express, { Router, type RequestHandler } from 'express';
import type { AppDeps } from '../api/deps.js';
import { ApiHttpError, notFound, wrap } from '../api/errors.js';
import { safeSecretEqual } from '../lib/crypto.js';
import { log } from '../logger.js';
import { INTERNAL_AUTH_FAILURE_LIMIT, InternalAuthFailureTracker } from './authFailures.js';
import { betaInvitesHandler } from './betaInvites.js';
import { mediaRunHandler } from './jobs/mediaRun.js';
import { lecturesRunHandler } from './jobs/lecturesRun.js';
import { reviewsRunHandler } from './jobs/reviewsRun.js';
import { raiseOpsAlert } from './opsAlerts.js';
import { testAccountsHandler } from './testAccounts.js';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';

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
  router.post('/jobs/media/run', wrap(mediaRunHandler(deps)));
  // API-42: S2-2는 고착 통화 정리만 한다(복기는 S3-1).
  router.post('/jobs/reviews/run', wrap(reviewsRunHandler(deps)));
  router.post('/jobs/lectures/run', wrap(lecturesRunHandler(deps)));
  // 비밀이 맞아도 없는 경로는 같은 형식의 404.
  router.use((_req, _res, next) => next(notFound()));
  return router;
}

