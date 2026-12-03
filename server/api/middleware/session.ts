import type { RequestHandler } from 'express';
import { AuthVerificationError, type AuthAdapter } from '../../adapters/auth.js';
import { SESSION_CHECK_REVOKED, SESSION_COOKIE_NAME } from '../../config/session.js';
import { cookieOf, type SessionLocals } from '../context.js';
import { unauthorized } from '../errors.js';

/**
 * 세션 쿠키를 검증해 res.locals.session에 uid·이메일을 둔다. uid는 오직 여기서만 얻는다(경로·본문 금지).
 * 쿠키가 없거나 만료·위조·폐기면 401.
 */
export function requireSession(auth: AuthAdapter): RequestHandler {
  return (req, res, next) => {
    const cookie = cookieOf(req, SESSION_COOKIE_NAME);
    if (cookie === undefined || cookie.length === 0) {
      next(unauthorized());
      return;
    }
    auth.verifySessionCookie(cookie, SESSION_CHECK_REVOKED).then(
      (identity) => {
        (res.locals as SessionLocals).session = identity;
        next();
      },
      (error: unknown) => {
        next(error instanceof AuthVerificationError ? unauthorized('로그인이 만료되었습니다. 다시 로그인해 주세요.') : error);
      },
    );
  };
}
