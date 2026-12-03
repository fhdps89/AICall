import type { RequestHandler } from 'express';
import { ApiHttpError } from '../errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Origin 허용 목록 검사. GET·HEAD·OPTIONS를 뺀 모든 /api 요청(로그인 POST /api/session 포함)에 적용한다. 이중 제출 CSRF 검사와 별개로 함께 돈다.
 * Origin 헤더가 없거나(missing), `null`이거나, 목록에 없으면 403 CSRF_FAILED. 정확히 일치해야 한다(접두 일치 금지).
 *
 * 헤더가 없는 요청을 거부하는 이유: 브라우저는 다른 사이트에서 보내는 POST에 항상 Origin을 붙이고, 같은 출처 fetch POST에도
 * 최신 브라우저는 붙인다. 이 API의 정상 호출자는 브라우저뿐이므로(서버 간 호출은 /internal이 따로 있다) 헤더가 없는 쓰기 요청은
 * 안전한 쪽으로 거부한다. 서버 간 /api 호출이 생기면 그때 이 정책을 다시 정한다.
 */
export function requireAllowedOrigin(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !allowed.has(origin)) {
      next(new ApiHttpError(403, 'CSRF_FAILED', '허용되지 않은 접속 경로입니다.'));
      return;
    }
    next();
  };
}
