import { Router } from 'express';
import { z } from 'zod';
import type { CallService } from '../modules/call/callService.js';
import { callEngineUnavailable } from '../modules/call/errors.js';
import { accountOf, requestDb } from './context.js';
import type { AppDeps } from './deps.js';
import { validationFailed, wrap } from './errors.js';
import { requireConsent } from './middleware/consent.js';

const EmptyBody = z.object({}).strict();

/**
 * API-10 `POST /api/calls` 요청 본문 `{}` → `201 {call_id}`. 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다.
 * 오류: 403(동의 없음), 429 `CAP_CALL_SEC`(남은 하루 상한 60초 미만), 503 `MAINTENANCE`(유지보수 모드).
 * 통화 시작 횟수 8회 429는 S5-3에서 건다.
 */
export function createCallsRouter(deps: Pick<AppDeps, 'db'>, calls: CallService | undefined): Router {
  const router = Router();
  router.post(
    '/calls',
    requireConsent,
    wrap(async (req, res) => {
      if (!EmptyBody.safeParse(req.body ?? {}).success) {
        throw validationFailed();
      }
      if (!calls) {
        throw callEngineUnavailable();
      }
      const result = await calls.createCall(requestDb(res, deps.db), accountOf(res));
      res.status(201).json(result);
    }),
  );
  return router;
}
