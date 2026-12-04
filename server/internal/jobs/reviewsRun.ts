import type { Request, Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import type { CallStatus } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { requestDb } from '../../api/context.js';
import type { AppDeps } from '../../api/deps.js';
import { validationFailed } from '../../api/errors.js';
import { InvalidTransitionError } from '../../domain/stateMachines.js';
import { txUpdateValidated, type Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { CallSessionSchema } from '../../lib/schema/index.js';
import { log, type LogOptions } from '../../logger.js';
import { ACCOUNTS_COLLECTION } from '../../modules/account/paths.js';
import { txIncrementCallUsage, txReadUsage } from '../../modules/call/dailyLimit.js';
import { resolveEndTransition, resolveSetupFailure, usageDelta } from '../../modules/call/endMapping.js';
import { isLiveStuck, isSetupStuck } from '../../modules/call/heartbeat.js';
import type { EndProcessor } from '../../modules/call/endCall.js';
import { endProcessorFor } from '../../api/endProcessor.js';
import { callDocPath, callsCollectionPath } from '../../modules/call/paths.js';
import { checkDailyCostCap } from '../../modules/cost/costAlert.js';

/** 각 run POST의 시간 예산(제안치, Part3 §6 공통). */
export const REVIEWS_RUN_BUDGET_MS = 240_000;

export interface ReviewsRunResult {
  remaining: number;
  processed: number;
}

export interface ReviewsRunDeps {
  db: Db;
  clock: Clock;
  /** 종료 처리기(S3-1). 없으면 고착 통화 정리만 한다(S2-2 동작). */
  endProcessor?: EndProcessor;
  sink?: LogOptions['sink'];
}

type StuckKind = 'live' | 'setup';

interface StuckCall {
  uid: string;
  callId: string;
  kind: StuckKind;
}

const STUCK_STATUSES: readonly CallStatus[] = ['live', 'created', 'connecting'];

function millisOf(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

/** 고착 판정. live는 마지막 하트비트(없으면 started_at)에서 2분 초과, created·connecting은 started_at에서 60초 초과. */
function stuckKind(data: Record<string, unknown>, nowMs: number): StuckKind | null {
  const status = data.status as CallStatus;
  const startedMs = millisOf(data.started_at);
  if (startedMs === null) return null;
  if (status === 'live') {
    return isLiveStuck(millisOf(data.last_heartbeat_at) ?? startedMs, nowMs) ? 'live' : null;
  }
  if (status === 'created' || status === 'connecting') {
    return isSetupStuck(startedMs, nowMs) ? 'setup' : null;
  }
  return null;
}

/** 계정마다 상태 질의 3번(단일 필드 동등, 컬렉션 하나씩). 계정은 11개 안팎이다. */
async function collectStuckCalls(db: Db, nowMs: number): Promise<StuckCall[]> {
  const stuck: StuckCall[] = [];
  const accounts = await db.list(ACCOUNTS_COLLECTION);
  for (const account of accounts) {
    for (const status of STUCK_STATUSES) {
      const rows = await db.list(callsCollectionPath(account.id), { field: 'status', op: '==', value: status });
      for (const row of rows) {
        const kind = stuckKind(row.data, nowMs);
        if (kind !== null) stuck.push({ uid: account.id, callId: row.id, kind });
      }
    }
  }
  return stuck;
}

/**
 * 한 건 정리(트랜잭션 안에서 상태·시각을 다시 확인한다).
 *  - live 고착 → `ended_interrupted(server_restart)`. 사용분은 started_at~마지막 하트비트, server_restart는 보상 사유라 같은 초를 보상분에도 더한다.
 *  - created·connecting 고착 → `failed`(상한 차감 없음).
 * 그 사이 상태가 바뀌었으면(통화가 살아났거나 이미 끝남) 아무것도 쓰지 않는다.
 */
async function closeStuckCall(db: Db, clock: Clock, target: StuckCall): Promise<boolean> {
  const path = callDocPath(target.uid, target.callId);
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    const now = clock.now();
    if (data === null || stuckKind(data, now.getTime()) !== target.kind) return false;
    const startedMs = millisOf(data.started_at) as number;
    const date = kstDate(new Date(startedMs));
    if (target.kind === 'setup') {
      resolveSetupFailure(data.status as CallStatus);
      txUpdateValidated(tx, CallSessionSchema, path, { status: 'failed', ended_at: Timestamp.fromDate(now) });
      return true;
    }
    const usage = await txReadUsage(tx, target.uid, date);
    const transition = resolveEndTransition({ from: 'live', reason: 'server_restart', engineFatal: false, beforeFirstAudio: false });
    const lastAliveMs = millisOf(data.last_heartbeat_at) ?? startedMs;
    const durationSec = Math.max(0, Math.round((lastAliveMs - startedMs) / 1000));
    txUpdateValidated(tx, CallSessionSchema, path, {
      status: transition.status,
      end_reason: 'server_restart',
      ended_at: Timestamp.fromDate(now),
      duration_sec: durationSec,
    });
    const delta = usageDelta(durationSec, transition);
    if (delta.used > 0) {
      txIncrementCallUsage(tx, usage, {
        uid: target.uid,
        date,
        accountKind: data.account_kind === 'test' ? 'test' : 'real',
        now,
        callSecUsed: delta.used,
        callSecRefunded: delta.refunded,
      });
    }
    return true;
  });
}

/**
 * API-42 본체. 시간 예산 안에서 ① 고착 통화를 닫고(S2-2; 끊긴 통화는 닫는 즉시 녹음을 올린다)
 * ② 복기가 안 된 `ended`와, 종료 뒤 10분이 지난 `ended_interrupted`를 복기해 `{remaining, processed}`를 돌려준다(S3-1).
 * 하트비트는 통화 중 받은 프레임 시각으로만 쓰므로, 서버가 죽었거나 프레임이 끊긴 통화는 여기서 닫힌다.
 * 복기 커밋이 실패한 통화는 `next_retry_at`(+10·+20·+30분)이 될 때까지 건너뛰고(처리·남음에 세지 않음), 네 번째 실패가 최종 실패(`REVIEW_COMMIT_FAILED`)다.
 */
export async function runReviewsJob(deps: ReviewsRunDeps, budgetMs: number = REVIEWS_RUN_BUDGET_MS): Promise<ReviewsRunResult> {
  const startMs = deps.clock.now().getTime();
  const deadlineMs = startMs + budgetMs;
  const logOptions: LogOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  const targets = await collectStuckCalls(deps.db, startMs);
  let processed = 0;
  let closed = { live: 0, setup: 0 };
  for (const target of targets) {
    if (deps.clock.now().getTime() >= deadlineMs) break;
    try {
      if (await closeStuckCall(deps.db, deps.clock, target)) {
        closed = { ...closed, [target.kind]: closed[target.kind] + 1 };
        if (target.kind === 'live') {
          await deps.endProcessor?.recordInterrupted(target.uid, target.callId);
        }
      }
    } catch (error) {
      if (!(error instanceof InvalidTransitionError)) {
        log(
          { stage: 'reviews_run_stuck', status: 'error', call_id: target.callId, extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
          logOptions,
        );
      }
    }
    processed += 1;
  }
  let remaining = targets.length - processed;

  let reviewed = 0;
  if (deps.endProcessor) {
    const candidates = await deps.endProcessor.listReviewCandidates();
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index] as { uid: string; callId: string };
      if (deps.clock.now().getTime() >= deadlineMs) {
        remaining += candidates.length - index;
        break;
      }
      try {
        const result = await deps.endProcessor.processEnded(candidate.uid, candidate.callId);
        if (result === 'reviewed') {
          reviewed += 1;
          processed += 1;
        } else if (result === 'pending') {
          processed += 1;
        }
      } catch (error) {
        if (!(error instanceof InvalidTransitionError)) {
          log(
            { stage: 'reviews_run_review', status: 'error', call_id: candidate.callId, extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
            logOptions,
          );
        }
      }
    }
  }
  // S5-3: 끝에서 real 하루 원가가 $25를 넘었는지 본다(경보만, 차단 없음). 실패해도 잡 결과는 그대로다.
  try {
    await checkDailyCostCap({ db: deps.db, clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) });
  } catch (error) {
    log({ stage: 'cost_cap_check', status: 'error', extra: { error_name: error instanceof Error ? error.name : 'unknown' } }, logOptions);
  }
  log(
    {
      stage: 'reviews_run',
      status: 'ok',
      latency_ms: deps.clock.now().getTime() - startMs,
      extra: { processed, remaining, reviewed, stuck_live_closed: closed.live, stuck_setup_failed: closed.setup },
    },
    logOptions,
  );
  return { remaining, processed };
}

const EmptyBodySchema = z.object({}).strict();

/** API-42 POST /internal/jobs/reviews/run `{}` → `{remaining, processed}`. 비밀이 틀리면 라우터가 이미 404로 끊는다. */
export function reviewsRunHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    if (!EmptyBodySchema.safeParse(req.body ?? {}).success) {
      throw validationFailed();
    }
    const result = await runReviewsJob(
      {
        db: requestDb(res, deps.db),
        clock: deps.clock,
        ...(endProcessorFor(deps) ? { endProcessor: endProcessorFor(deps) as EndProcessor } : {}),
        ...(deps.sink ? { sink: deps.sink } : {}),
      },
      deps.reviewsRunBudgetMs ?? REVIEWS_RUN_BUDGET_MS,
    );
    res.status(200).json(result);
  };
}
