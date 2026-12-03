import type { Request, Response } from 'express';
import { z } from 'zod';
import { requestDb } from '../../api/context.js';
import type { AppDeps } from '../../api/deps.js';
import { ApiHttpError, validationFailed } from '../../api/errors.js';
import { lectureRunnerDeps } from '../../api/lectureDeps.js';
import { LECTURE_RUN_BUDGET_MS } from '../../config/caps.js';
import { log } from '../../logger.js';
import { runLectures } from '../../modules/lecture/batch.js';

const EmptyBodySchema = z.object({}).strict();

/**
 * API-40 POST /internal/jobs/lectures/run `{}` → `{remaining, processed}`. 비밀이 틀리면 라우터가 이미 404로 끊는다.
 * 04:00(KST) 이후면 그날 잡을 만들고, 240초 예산 안에서 실행 가능한 잡을 돌린다. 웹 푸시 발송·폴러 감시(`last_internal_run_at`)는 S4-2.
 */
export function lecturesRunHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    if (!EmptyBodySchema.safeParse(req.body ?? {}).success) {
      throw validationFailed();
    }
    const runner = lectureRunnerDeps(deps, requestDb(res, deps.db));
    if (runner === null) throw new ApiHttpError(503, 'MAINTENANCE', '강의 엔진이 설정되지 않았습니다.');
    const startMs = deps.clock.now().getTime();
    const result = await runLectures(runner, runner.engine.runBudgetMs ?? LECTURE_RUN_BUDGET_MS);
    log(
      {
        stage: 'lectures_run',
        status: 'ok',
        latency_ms: deps.clock.now().getTime() - startMs,
        extra: {
          processed: result.processed,
          remaining: result.remaining,
          created: result.created.created,
          window_open: result.created.window_open,
          outcomes: result.outcomes.join(','),
        },
      },
      { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) },
    );
    res.status(200).json({ remaining: result.remaining, processed: result.processed });
  };
}
