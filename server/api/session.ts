import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { AuthVerificationError } from '../adapters/auth.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SEC } from '../config/session.js';
import type { RequestLogLocals } from '../lib/firestore.js';
import { loadAccount } from '../modules/account/load.js';
import { accountDisabled } from '../modules/account/errors.js';
import type { SessionResponse } from '../../shared/types/api.js';
import { requestDb } from './context.js';
import type { AppDeps } from './deps.js';
import { unauthorized, validationFailed, wrap } from './errors.js';

const BodySchema = z.object({ idToken: z.string().min(1).max(8192) }).strict();

// 쿠키 값 자리에 안전하게 넣을 수 있는 문자만(Firebase 세션 쿠키는 JWT라 base64url과 '.'뿐이다).
const COOKIE_VALUE = /^[A-Za-z0-9._~-]+$/;

/** ID 토큰의 auth_time이 이 시간보다 오래되면 세션 쿠키를 만들지 않는다(Firebase 권장: 약 5분). */
export const MAX_SIGN_IN_AGE_MS = 5 * 60 * 1000;

function isRecentSignIn(authTimeSec: number | undefined, nowMs: number): boolean {
  return typeof authTimeSec === 'number' && Number.isFinite(authTimeSec) && nowMs - authTimeSec * 1000 <= MAX_SIGN_IN_AGE_MS;
}

const COMMON_ATTRIBUTES = `Max-Age=${SESSION_MAX_AGE_SEC}; Path=/; Secure; SameSite=Lax`;

/**
 * API-01 POST /api/session: Firebase ID 토큰을 14일 세션 쿠키(HttpOnly·Secure·SameSite=Lax)로 바꾸고,
 * 이중 제출용 csrf_token 쿠키(HttpOnly 아님)를 함께 내린다. 로그인 전이라 CSRF 쿠키가 없으므로 CSRF 대신 Origin 허용 목록만 본다(app.ts의 /api 마운트에서 모든 쓰기 요청에 적용).
 * 쓰기 0건. 초대 여부는 여기서 보지 않는다(계정 생성 API-02가 403 NOT_INVITED로 막는다).
 */
export function createSessionRouter(deps: Pick<AppDeps, 'auth' | 'db' | 'clock'>): Router {
  const router = Router();
  router.post(
    '/session',
    wrap(async (req, res) => {
      const body = BodySchema.safeParse(req.body);
      if (!body.success) {
        throw validationFailed();
      }
      let identity;
      let sessionCookie;
      try {
        identity = await deps.auth.verifyIdToken(body.data.idToken);
        // 초대는 이메일로 확인하므로 인증된 이메일만 받는다.
        if (identity.email_verified !== true) {
          throw new AuthVerificationError();
        }
        // 유출된 ID 토큰(유효 1시간)으로 14일 세션을 만들지 못하게, 방금(5분 안에) 로그인한 토큰만 받는다.
        if (!isRecentSignIn(identity.auth_time, deps.clock.now().getTime())) {
          throw new AuthVerificationError();
        }
        sessionCookie = await deps.auth.createSessionCookie(body.data.idToken, SESSION_MAX_AGE_SEC * 1000);
      } catch (error) {
        if (error instanceof AuthVerificationError) {
          throw unauthorized('로그인 정보를 확인하지 못했습니다. 다시 로그인해 주세요.');
        }
        throw error;
      }
      if (!COOKIE_VALUE.test(sessionCookie)) {
        throw new Error('unexpected session cookie format');
      }

      const account = await loadAccount(requestDb(res, deps.db), identity.uid);
      if (account?.status === 'disabled') {
        // 정지 계정에는 세션을 내리지 않는다.
        throw accountDisabled();
      }

      const csrfToken = randomBytes(32).toString('hex');
      res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=${sessionCookie}; ${COMMON_ATTRIBUTES}; HttpOnly`);
      res.append('Set-Cookie', `${CSRF_COOKIE_NAME}=${csrfToken}; ${COMMON_ATTRIBUTES}`);
      const locals = res.locals as RequestLogLocals;
      if (account) {
        locals.accountKind = account.kind;
        locals.logExtra = { uid: account.uid };
      }
      res.status(200).json({ account_exists: account !== null } satisfies SessionResponse);
    }),
  );
  return router;
}
