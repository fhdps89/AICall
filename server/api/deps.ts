import type { AuthAdapter } from '../adapters/auth.js';
import type { Clock } from '../adapters/clock.js';
import type { Db } from '../lib/firestore.js';
import type { LogOptions } from '../logger.js';

/** 인증·계정 라우트와 내부 라우트가 쓰는 의존성. 실제 값은 startServer 때만 만든다(import 때는 만들지 않는다). */
export interface AppDeps {
  db: Db;
  auth: AuthAdapter;
  clock: Clock;
  /** `X-Internal-Secret` 기대값(ONCALL_V2_INTERNAL_SECRET). 로그·응답에 쓰지 않는다. */
  internalSecret: string;
  /** POST /api/session의 Origin 허용 목록(소문자 비교 없이 정확히 일치). */
  allowedOrigins: readonly string[];
  /** 오류 로그를 가로채는 테스트용 출력. */
  sink?: LogOptions['sink'];
}
