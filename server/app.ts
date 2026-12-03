import express, { type Express } from 'express';
import { createHealthRouter } from './api/health.js';
import { meterMiddleware, type MeterMiddlewareOptions } from './lib/firestore.js';

export interface CreateAppOptions {
  version: string;
  /** 주면 요청마다 Firestore 계측 미들웨어를 붙이고 응답 뒤 로그 한 줄을 남긴다. 없으면 /api/health 동작 그대로. */
  requestMeter?: MeterMiddlewareOptions;
}

export function createApp({ version, requestMeter }: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  if (requestMeter) {
    app.use(meterMiddleware(requestMeter));
  }
  app.use(createHealthRouter({ version }));
  return app;
}
