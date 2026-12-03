import express, { type Express } from 'express';
import { createAccountRouter } from './api/account.js';
import type { AppDeps } from './api/deps.js';
import { createErrorHandler } from './api/errors.js';
import { createHealthRouter } from './api/health.js';
import { createHomeRouter } from './api/home.js';
import { requireAllowedOrigin } from './api/middleware/origin.js';
import { createAuthChain } from './api/middleware/chain.js';
import { createSessionRouter } from './api/session.js';
import { createInternalRouter } from './internal/router.js';
import { logBaseUrl, meterMiddleware, type MeterMiddlewareOptions } from './lib/firestore.js';

export interface CreateAppOptions {
  version: string;
  /** 주면 요청마다 Firestore 계측 미들웨어를 붙이고 응답 뒤 로그 한 줄을 남긴다. 없으면 /api/health 동작 그대로. */
  requestMeter?: MeterMiddlewareOptions;
  /**
   * 주면 인증·계정·홈·내부 라우트를 마운트한다(S1-3). 없으면 /api/health만 있다.
   * 이 객체는 startServer 때만 만들고(Firebase 초기화 포함) import 때는 만들지 않는다.
   */
  deps?: AppDeps;
}

export function createApp({ version, requestMeter, deps }: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  // 요청 로그에는 항상 version이 실린다(고정 필드 7개 + version, S1-3 수용 기준 5). deps가 있으면 계측을 자동으로 붙인다.
  const meterOptions = requestMeter ?? (deps ? { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) } : undefined);
  if (meterOptions) {
    app.use(meterMiddleware({ version, ...meterOptions }));
  }
  app.use(createHealthRouter({ version }));
  if (deps) {
    // /api는 쓰기 요청마다 Origin 허용 목록을 먼저 본다(세션 검증보다 앞: 위조 요청이 Firebase 호출까지 못 가게). JSON 본문은 /api에서만 파싱한다.
    // /internal은 비밀 검사를 통과한 뒤에만 본문을 파싱한다(비밀 없는 잘못된 JSON도 404).
    app.use(
      '/api',
      logBaseUrl,
      requireAllowedOrigin(deps.allowedOrigins),
      express.json({ limit: '16kb' }),
      createSessionRouter(deps),
      ...createAuthChain(deps),
      createAccountRouter(deps),
      createHomeRouter(deps),
    );
    app.use('/internal', logBaseUrl, createInternalRouter(deps));
    app.use(createErrorHandler(deps.clock, deps.sink));
  }
  return app;
}
