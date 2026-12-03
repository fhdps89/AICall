import type { Request, Response } from 'express';
import { z } from 'zod';
import { requestDb } from '../../api/context.js';
import type { AppDeps } from '../../api/deps.js';
import { validationFailed } from '../../api/errors.js';
import type { Db } from '../../lib/firestore.js';
import { kstAt, kstDate } from '../../lib/kstDate.js';
import { log } from '../../logger.js';
import { collectLectureTargets, expireTarget, listAccounts, reportOrphans, scanUserFolders } from '../../modules/media/expire.js';
import { checkQuota } from '../../modules/media/quota.js';
import type { MediaDeps } from '../../modules/media/types.js';
import { raiseOpsAlert } from '../opsAlerts.js';

/** 각 run POST의 시간 예산(제안치, Part3 §6 공통). */
export const MEDIA_RUN_BUDGET_MS = 240_000;

export interface MediaRunResult {
  /** 이번 예산 안에 처리하지 못한 만료 대상 수. 0보다 크면 폴러가 곧바로 다시 부른다. */
  remaining: number;
  /** 이번 호출이 시도한 만료 대상 수(삭제 성공·실패 모두. 실패한 삭제는 다음 틱에서 다시 시도). */
  processed: number;
}

/** 04:00~05:00(KST)의 run만 고아 파일 점검(Drive 폴더 전체 대조)을 한다. 나머지 10분 틱은 만료 처리만 해서 읽기를 아낀다. */
function inOrphanScanWindow(now: Date): boolean {
  const day = kstDate(now);
  return now.getTime() >= kstAt(day, '04:00').getTime() && now.getTime() < kstAt(day, '05:00').getTime();
}

/**
 * API-43 본체. ① 쿼터 확인(`about.get`, 90% 이상이면 `QUOTA_90` 날짜당 1건; 성공하면 인증 차단 해제)
 * ② 만료된 강의·녹음 파일을 시간 예산 안에서 영구 삭제하고 `drive_file_id`를 비움(실패한 삭제는 메타가 남아 다음 run에서 재시도)
 * ③ 04:00대 run은 고아 파일을 로그 + MediaAudit으로만 기록(경보 코드 없음).
 * 인증이 막혀 있으면(갱신 토큰 거부) 드라이브 작업을 건너뛰고 `{0, 0}`을 돌려준다. 즉시 다시 불러도 소용없어서 다음 틱이 재시도한다.
 */
export async function runMediaJob(deps: MediaDeps, budgetMs: number): Promise<MediaRunResult> {
  const startMs = deps.clock.now().getTime();
  const deadlineMs = startMs + budgetMs;
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };

  await checkQuota(deps);
  if (deps.guard.blocked) {
    log({ stage: 'media_run', status: 'error', extra: { blocked: true, processed: 0, remaining: 0 } }, logOptions);
    return { remaining: 0, processed: 0 };
  }

  const now = deps.clock.now();
  const accounts = await listAccounts(deps.db);
  const lectureTargets = await collectLectureTargets(deps.db, now, accounts);
  const scan = await scanUserFolders(deps, now, accounts, { orphans: inOrphanScanWindow(now) });
  const targets = [...lectureTargets, ...scan.recordingTargets];

  let processed = 0;
  for (const target of targets) {
    if (deps.guard.blocked || deps.clock.now().getTime() >= deadlineMs) {
      break;
    }
    await expireTarget(deps, target);
    processed += 1;
  }
  const remaining = deps.guard.blocked ? 0 : targets.length - processed;
  const orphansReported = deps.guard.blocked ? 0 : await reportOrphans(deps, scan.orphans);

  log(
    { stage: 'media_run', status: 'ok', latency_ms: deps.clock.now().getTime() - startMs, extra: { processed, remaining, orphans_reported: orphansReported } },
    logOptions,
  );
  return { remaining, processed };
}

/** 요청 하나의 Db(계측)와 경보 함수를 묶은 미디어 의존성. */
export function createMediaDeps(deps: AppDeps, db: Db): MediaDeps {
  return {
    db,
    drive: deps.drive,
    clock: deps.clock,
    guard: deps.driveGuard,
    raiseAlert: (code, accountKind, detail) => raiseOpsAlert(db, deps.clock, code, accountKind, detail),
    ...(deps.sink ? { sink: deps.sink } : {}),
    ...(deps.driveRootFolderId ? { driveRootFolderId: deps.driveRootFolderId } : {}),
  };
}

const EmptyBodySchema = z.object({}).strict();

/** API-43 POST /internal/jobs/media/run `{}` → `{remaining, processed}`. 비밀이 틀리면 라우터가 이미 404(본문 파싱 전)로 끊는다. */
export function mediaRunHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    if (!EmptyBodySchema.safeParse(req.body ?? {}).success) {
      throw validationFailed();
    }
    const result = await runMediaJob(createMediaDeps(deps, requestDb(res, deps.db)), deps.mediaRunBudgetMs ?? MEDIA_RUN_BUDGET_MS);
    res.status(200).json(result);
  };
}
