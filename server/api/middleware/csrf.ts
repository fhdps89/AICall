import type { RequestHandler } from 'express';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '../../config/session.js';
import { safeSecretEqual } from '../../lib/crypto.js';
import { cookieCount, cookieOf } from '../context.js';
import { ApiHttpError } from '../errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 이중 제출 CSRF 검사: 상태를 바꾸는 요청은 `csrf_token` 쿠키와 같은 값을 `X-CSRF-Token` 헤더로 보내야 한다.
 * 헤더나 쿠키가 없거나 다르면 403 CSRF_FAILED. 같은 이름의 csrf 쿠키가 둘 이상 실려 오면(형제 도메인의 덮어쓰기 시도) 값이 같아도 거부한다.
 * GET·HEAD·OPTIONS는 검사하지 않는다(GET은 어차피 쓰기가 막힌다). Origin 허용 목록 검사(origin.ts)가 이 검사와 함께 모든 쓰기 요청에 적용된다.
 */
export const requireCsrf: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }
  const header = req.headers[CSRF_HEADER_NAME];
  const cookie = cookieOf(req, CSRF_COOKIE_NAME);
  if (cookieCount(req, CSRF_COOKIE_NAME) > 1 || typeof header !== 'string' || cookie === undefined || !safeSecretEqual(header, cookie)) {
    next(new ApiHttpError(403, 'CSRF_FAILED', '요청을 확인하지 못했습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.'));
    return;
  }
  next();
};
