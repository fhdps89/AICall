import type { Request, Response } from 'express';
import { z } from 'zod';
import { requestDb } from '../../api/context.js';
import type { AppDeps } from '../../api/deps.js';
import { validationFailed } from '../../api/errors.js';
import { LECTURE_RUN_BUDGET_MS } from '../../config/caps.js';
import { kstDate } from '../../lib/kstDate.js';
import { KstDateSchema } from '../../lib/schema/index.js';
import { log } from '../../logger.js';
import { listAccounts } from '../../modules/media/expire.js';
import { lectureDocPath } from '../../modules/media/paths.js';
import { preflightLecture, preflightResultsFor, type PreflightTarget } from '../../modules/media/preflight.js';
import { checkQuota } from '../../modules/media/quota.js';
import type { MediaDeps } from '../../modules/media/types.js';
import type { KstDate } from '../../../shared/types/common.js';
import { createMediaDeps } from './mediaRun.js';

const PreflightBodySchema = z.object({ date: KstDateSchema.optional() }).strict();

export interface PreflightRunResult {
  /** 예산 안에 확인하지 못한 대상 수. 0보다 크면 폴러가 곧바로 다시 부른다. */
  remaining: number;
  /** 이번 호출에서 확인을 마친 대상 수(성공·실패 모두). */
  processed: number;
  /** 그중 최종 실패(→ `playable=false`) 수. */
  failed: number;
}

/**
 * 그날 발송 대상: `playable=true`이고 드라이브 파일이 있는 DailyLecture. 오늘 이미 같은 파일로 프리플라이트 감사가 남았으면 뺀다
 * (그래서 `remaining`이 있는 재호출이 처음부터 다시 확인하지 않는다. 재생성으로 파일이 바뀌면 다시 대상이 된다).
 */
export async function collectPreflightTargets(deps: Pick<MediaDeps, 'db'>, date: KstDate): Promise<PreflightTarget[]> {
  const done = await preflightResultsFor(deps.db, date);
  const targets: PreflightTarget[] = [];
  for (const account of await listAccounts(deps.db)) {
    const docPath = lectureDocPath(account.uid, date);
    const data = await deps.db.get(docPath);
    if (data === null || data.playable !== true) continue;
    const fileId = data.drive_file_id;
    if (typeof fileId !== 'string' || fileId.length === 0 || done.has(fileId)) continue;
    targets.push({
      uid: account.uid,
      accountKind: account.accountKind,
      docPath,
      path: typeof data.drive_path === 'string' ? data.drive_path : docPath,
      fileId,
      bytes: Number(data.audio_bytes),
      sha256: String(data.audio_sha256),
    });
  }
  return targets;
}

/**
 * API-41 본체. ① 쿼터 확인(성공하면 인증 차단 해제, 90% 이상이면 `QUOTA_90`) ② 대상마다 휴지통·메타 일치·Range 16KB 재확인
 * (실패 시 같은 요청에서 재시도, 감사 1건, 최종 실패면 `playable=false`) ③ 시간 예산이 끝나면 남은 수를 `remaining`으로 돌려준다.
 * 인증이 막혀 있으면 확인을 멈추고 `remaining=0`(즉시 재호출해도 소용없음, 다음 틱이 다시 본다. `DRIVE_AUTH_FAILED`는 이미 올라감).
 */
export async function runPreflight(deps: MediaDeps, date: KstDate, budgetMs: number): Promise<PreflightRunResult> {
  const startMs = deps.clock.now().getTime();
  const deadlineMs = startMs + budgetMs;
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  await checkQuota(deps);
  if (deps.guard.blocked) {
    log({ stage: 'lecture_preflight', status: 'error', extra: { blocked: true, processed: 0, remaining: 0 } }, logOptions);
    return { remaining: 0, processed: 0, failed: 0 };
  }
  const targets = await collectPreflightTargets(deps, date);
  let processed = 0;
  let failed = 0;
  for (const target of targets) {
    if (deps.guard.blocked || deps.clock.now().getTime() >= deadlineMs) break;
    const outcome = await preflightLecture(deps, target);
    if (outcome.result === 'auth_blocked') break;
    processed += 1;
    if (outcome.result === 'fail') failed += 1;
  }
  const remaining = deps.guard.blocked ? 0 : targets.length - processed;
  log(
    { stage: 'lecture_preflight', status: 'ok', latency_ms: deps.clock.now().getTime() - startMs, extra: { date, processed, failed, remaining } },
    logOptions,
  );
  return { remaining, processed, failed };
}

/** API-41 `POST /internal/jobs/lectures/preflight` `{date?}` → `{remaining, processed, failed}`. 날짜가 없으면 오늘(KST). */
export function preflightHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const parsed = PreflightBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw validationFailed();
    const date = parsed.data.date ?? kstDate(deps.clock.now());
    const result = await runPreflight(createMediaDeps(deps, requestDb(res, deps.db)), date, LECTURE_RUN_BUDGET_MS);
    res.status(200).json(result);
  };
}
