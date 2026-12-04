import { Router } from 'express';
import { z } from 'zod';
import type { LectureRegenerateResponse } from '../../shared/types/api.js';
import { LECTURE_RUN_BUDGET_MS } from '../config/caps.js';
import { KstDateSchema } from '../lib/schema/index.js';
import { LectureRegenError, startRegeneration } from '../modules/lecture/regenerate.js';
import { runLectureJob } from '../modules/lecture/runner.js';
import { accountOf, requestDb, sessionOf } from './context.js';
import type { AppDeps } from './deps.js';
import { ApiHttpError, notFound, validationFailed, wrap } from './errors.js';
import { lectureRunnerDeps } from './lectureDeps.js';

const RegenerateBody = z.object({ confirm: z.literal(true) }).strict();

function mapRegenError(error: LectureRegenError): ApiHttpError {
  switch (error.code) {
    case 'NOT_TODAY':
      return new ApiHttpError(409, 'NOT_TODAY', '오늘 강의만 다시 만들 수 있어요.');
    case 'NOT_READY':
      return new ApiHttpError(409, 'NOT_READY', '강의를 만드는 중이에요. 잠시 뒤에 다시 시도해 주세요.');
    case 'CAP_LECTURE':
      return new ApiHttpError(429, 'CAP_LECTURE', '오늘은 강의를 더 만들 수 없어요. 내일 다시 시도해 주세요.');
    case 'CAP_TTS':
      return new ApiHttpError(429, 'CAP_TTS', '오늘 음성 생성 한도에 이르렀어요. 내일 다시 시도해 주세요.');
    case 'NOT_FOUND':
      return notFound('오늘 강의가 없어요.');
  }
}

/**
 * 강의 API(S4-1). 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다. uid는 세션에서만 얻는다.
 *  - API-24 `POST /lectures/:date/regenerate` `{confirm:true}` → 잡 예산(240초) 안에 ready면 `200 {status:'ready'}`,
 *    아니면 `202 {status:'generating'}`(쿨다운·양보·리스 상실 포함). 동기 실행이 failed로 끝나면 503 `INTERNAL`.
 *    409 `NOT_TODAY`·`NOT_READY`, 404, 429 `CAP_LECTURE`·`CAP_TTS`, 503 `MAINTENANCE`(엔진 미설정).
 * GET은 생성을 시작하지 않는다(강의 조회·재생은 S4-3).
 */
export function createLecturesRouter(deps: AppDeps): Router {
  const router = Router();

  router.post(
    '/lectures/:date/regenerate',
    wrap(async (req, res) => {
      const date = KstDateSchema.safeParse(String(req.params.date));
      const body = RegenerateBody.safeParse(req.body ?? {});
      if (!date.success || !body.success) throw validationFailed();
      const db = requestDb(res, deps.db);
      const runner = lectureRunnerDeps(deps, db);
      if (runner === null) throw new ApiHttpError(503, 'MAINTENANCE', '지금은 강의를 다시 만들 수 없어요.');
      const uid = sessionOf(res).uid;
      try {
        await startRegeneration(runner, uid, date.data, accountOf(res).kind);
      } catch (error) {
        if (error instanceof LectureRegenError) throw mapRegenError(error);
        throw error;
      }
      const budgetMs = runner.engine.regenSyncBudgetMs ?? LECTURE_RUN_BUDGET_MS;
      const result = await runLectureJob(runner, uid, date.data, { deadlineMs: deps.clock.now().getTime() + budgetMs });
      if (result.outcome === 'ready') {
        res.status(200).json({ status: 'ready' } satisfies LectureRegenerateResponse);
        return;
      }
      // 응답 상태는 200 ready·202 generating 둘뿐이다. 동기 실행이 failed로 끝나면 표준 오류 본문 503 INTERNAL.
      if (result.outcome === 'failed') throw new ApiHttpError(503, 'INTERNAL', '강의를 만들지 못했어요. 잠시 뒤에 다시 시도해 주세요.');
      res.status(202).json({ status: 'generating' } satisfies LectureRegenerateResponse);
    }),
  );

  return router;
}
