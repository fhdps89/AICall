import express, { Router, type RequestHandler } from 'express';
import type { AppDeps } from '../api/deps.js';
import { ApiHttpError, notFound, wrap } from '../api/errors.js';
import { safeSecretEqual } from '../lib/crypto.js';
import { betaInvitesHandler } from './betaInvites.js';
import { testAccountsHandler } from './testAccounts.js';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';

/**
 * `X-Internal-Secret` 검사 공통 미들웨어(상수 시간 비교). 헤더가 없거나 틀리면 존재 자체를 숨기려고 404로 응답한다.
 * 비밀 값은 응답·로그 어디에도 쓰지 않는다.
 */
export function requireInternalSecret(expected: string): RequestHandler {
  return (req, _res, next) => {
    const provided = req.headers[INTERNAL_SECRET_HEADER];
    if (typeof provided !== 'string' || !safeSecretEqual(provided, expected)) {
      next(new ApiHttpError(404, 'NOT_FOUND', '찾을 수 없습니다.'));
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
  router.use(requireInternalSecret(deps.internalSecret));
  router.use(express.json({ limit: '16kb' }));
  router.post('/test-accounts', wrap(testAccountsHandler(deps)));
  router.post('/beta-invites', wrap(betaInvitesHandler(deps)));
  // 비밀이 맞아도 없는 경로는 같은 형식의 404.
  router.use((_req, _res, next) => next(notFound()));
  return router;
}

