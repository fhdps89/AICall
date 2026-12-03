import type { KstDate } from '../../../shared/types/common.js';
import type { LectureJob } from '../../../shared/types/entities.js';
import { kstDate } from '../../lib/kstDate.js';
import { LectureJobSchema } from '../../lib/schema/index.js';
import { createDailyJobs, type JobCreateResult } from './jobCreate.js';
import { leaseExpired, waitingForRetry } from './lease.js';
import { LECTURE_JOBS_COLLECTION } from './paths.js';
import { runLectureJob, type LectureRunnerDeps, type RunOutcome } from './runner.js';

/**
 * API-40 본체: 04:00(KST) 이후면 그날 잡을 만들고(멱등), 시간 예산 안에서 당일 실행 가능한 잡
 * (`pending`, 또는 리스가 비었거나 지난 `generating`, 재시도 시각이 지난 것)을 하나씩 돌린다.
 * 예산이 끝나면 다음 단계 경계에서 리스를 반납하고 멈춘다. `remaining`은 이번에 손대지 못한 실행 가능 잡 수.
 */

export interface LecturesRunResult {
  remaining: number;
  processed: number;
}

export function isRunnable(job: LectureJob, nowMs: number): boolean {
  if (waitingForRetry(job, nowMs)) return false;
  return job.status === 'pending' || (job.status === 'generating' && leaseExpired(job, nowMs));
}

export async function listRunnableJobs(deps: Pick<LectureRunnerDeps, 'db' | 'clock'>, date: KstDate): Promise<LectureJob[]> {
  const rows = await deps.db.list(LECTURE_JOBS_COLLECTION, { field: 'date', op: '==', value: date });
  const nowMs = deps.clock.now().getTime();
  return rows.map((row) => LectureJobSchema.parse(row.data) as LectureJob).filter((job) => isRunnable(job, nowMs));
}

export async function runLectures(
  deps: LectureRunnerDeps,
  budgetMs: number,
): Promise<LecturesRunResult & { created: JobCreateResult; outcomes: RunOutcome[] }> {
  const startMs = deps.clock.now().getTime();
  const deadlineMs = startMs + budgetMs;
  const created = await createDailyJobs(deps);
  const date = kstDate(deps.clock.now());
  const jobs = await listRunnableJobs(deps, date);
  const outcomes: RunOutcome[] = [];
  let processed = 0;
  for (let index = 0; index < jobs.length; index += 1) {
    if (deps.clock.now().getTime() >= deadlineMs) {
      return { remaining: jobs.length - index, processed, created, outcomes };
    }
    const job = jobs[index] as LectureJob;
    const result = await runLectureJob(deps, job.uid, job.date, { deadlineMs });
    outcomes.push(result.outcome);
    if (result.outcome === 'yielded') return { remaining: jobs.length - index, processed, created, outcomes };
    if (result.outcome !== 'skipped') processed += 1;
  }
  return { remaining: 0, processed, created, outcomes };
}
