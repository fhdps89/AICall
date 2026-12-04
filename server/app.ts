import express, { type Express } from 'express';
import { createAccountRouter } from './api/account.js';
import { createCallsRouter } from './api/calls.js';
import { createCoachRouter } from './api/coach.js';
import { endProcessorFor } from './api/endProcessor.js';
import type { AppDeps } from './api/deps.js';
import { createErrorHandler } from './api/errors.js';
import { createHealthRouter } from './api/health.js';
import { createHomeRouter } from './api/home.js';
import { createMetricsRouter } from './api/metrics.js';
import { createLecturesRouter } from './api/lectures.js';
import { createMistakesRouter } from './api/mistakes.js';
import { createPushRouter } from './api/push.js';
import { requireAllowedOrigin } from './api/middleware/origin.js';
import { createAuthChain } from './api/middleware/chain.js';
import { createSessionRouter } from './api/session.js';
import { createInternalRouter } from './internal/router.js';
import { logBaseUrl, meterMiddleware, type MeterMiddlewareOptions } from './lib/firestore.js';
import { CallService } from './modules/call/callService.js';

export interface CreateAppOptions {
  version: string;
  /** 주면 요청마다 Firestore 계측 미들웨어를 붙이고 응답 뒤 로그 한 줄을 남긴다. 없으면 /api/health 동작 그대로. */
  requestMeter?: MeterMiddlewareOptions;
  /**
   * 주면 인증·계정·홈·내부 라우트를 마운트한다(S1-3). 없으면 /api/health만 있다.
   * 이 객체는 startServer 때만 만들고(Firebase 초기화 포함) import 때는 만들지 않는다.
   */
  deps?: AppDeps;
  /**
   * 통화 서비스(S2-2). WS 경로(`attachCallWebSocket`)와 같은 인스턴스를 써야 하므로 기동 코드가 만들어 넘긴다.
   * 없고 `deps.call`이 있으면 여기서 만든다(WS 없이 HTTP만 쓰는 경우).
   */
  callService?: CallService;
}

/** `deps.call`이 있으면 통화 서비스를 만든다. 없으면 undefined(통화 API 503). */
export function createCallService(deps: AppDeps): CallService | undefined {
  if (!deps.call) {
    return undefined;
  }
  return new CallService({
    db: deps.db,
    clock: deps.clock,
    llm: deps.call.llm,
    createLiveEngine: deps.call.createLiveEngine,
    engineName: deps.call.engineName,
    ...(deps.audio ? { audio: deps.audio } : {}),
    // 끊긴 통화는 닫히는 즉시 녹음을 올린다(S3-1). 처리기는 필요할 때 만든다.
    onEnded: (info) => endProcessorFor(deps)?.onCallEnded(info),
    ...(deps.sink ? { sink: deps.sink } : {}),
  });
}

export function createApp({ version, requestMeter, deps, callService }: CreateAppOptions): Express {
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
      createCallsRouter(deps, callService ?? createCallService(deps)),
      createMistakesRouter(deps),
      createLecturesRouter(deps),
      createMetricsRouter(deps),
      createPushRouter(deps),
      createCoachRouter(deps),
    );
    app.use('/internal', logBaseUrl, createInternalRouter(deps));
    app.use(createErrorHandler(deps.clock, deps.sink));
  }
  return app;
}
