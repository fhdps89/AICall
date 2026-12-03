import type { EnvMap } from './env.js';

// 쿠키 이름(`__Host-` 접두사 이유 포함)은 클라이언트(csrf 쿠키 읽기)도 써서 shared/session.ts에 있다.
export { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../../shared/session.js';
export const CSRF_HEADER_NAME = 'x-csrf-token';

/** 세션 쿠키 수명 14일(Firebase createSessionCookie 상한과 같다). */
export const SESSION_MAX_AGE_SEC = 14 * 24 * 60 * 60;

/**
 * 요청마다 세션 폐기 여부까지 확인한다(verifySessionCookie checkRevoked=true).
 * 베타 10명 규모라 확인 비용이 작다. 홈 로드 시간이 문제로 실측되면 false로 바꾼다(계정 정지는 status=disabled가 따로 막는다).
 */
export const SESSION_CHECK_REVOKED = true;

/** `ONCALL_V2_ALLOWED_ORIGINS`가 없을 때 쓰는 기본 허용 Origin. 현재 라이브 AI Studio 주소로, PROJECT_CONTEXT.md·README.md에 기록된 값이다(설계서가 아니다). */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = ['https://aicall.ai.studio'];

/**
 * 허용 Origin 목록: 쉼표로 구분한 환경 변수(비밀 아님). 비어 있거나 없으면 기본값.
 * 로컬 로그인 시험에서는 클라이언트 개발 서버 Origin(예: http://localhost:5173)을 넣는다.
 */
export function parseAllowedOrigins(env: EnvMap): readonly string[] {
  const parsed = (env.ONCALL_V2_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin.length > 0);
  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_ORIGINS;
}
