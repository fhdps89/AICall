import type { RequestHandler } from 'express';
import type { AppDeps } from '../deps.js';
import { requireCsrf } from './csrf.js';
import { loadAccountAndRejectDisabled } from './disabled.js';
import { requireSession } from './session.js';

/**
 * 로그인 뒤 모든 /api 라우트가 지나는 공통 순서: 세션(401) → CSRF(403, 상태를 바꾸는 요청만) → 계정 로드·disabled(403).
 * CSRF를 계정 읽기보다 앞에 둬서 위조 요청이 Firestore를 읽지 못하게 한다.
 */
export function createAuthChain(deps: Pick<AppDeps, 'auth' | 'db'>): RequestHandler[] {
  return [requireSession(deps.auth), requireCsrf, loadAccountAndRejectDisabled(deps)];
}
