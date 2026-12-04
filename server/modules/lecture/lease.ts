import { Timestamp } from 'firebase-admin/firestore';
import type { KstDate } from '../../../shared/types/common.js';
import type { LectureJob } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { LECTURE_HEARTBEAT_SEC, LECTURE_LEASE_SEC } from '../../config/caps.js';
import { assertTransition } from '../../domain/stateMachines.js';
import { txUpdateValidated, type Db, type DbTransaction } from '../../lib/firestore.js';
import { LectureJobSchema } from '../../lib/schema/index.js';
import { lectureJobDocPath } from './paths.js';

/**
 * 하트비트 리스와 `lease_epoch` 펜싱(설계서 §4.3).
 *  - 획득: 트랜잭션으로 `status=generating`, `lease_until=지금+150초`, `lease_epoch+1`을 함께 쓴다(pending → generating).
 *  - 인수: `generating`인데 `lease_until`이 지났거나 비었으면(반납) 다른 실행자가 `lease_epoch`를 올려 가져간다(generating → generating).
 *  - 연장: 실행 중 60초마다(단계 경계·TTS 조각 사이) `lease_until`을 늘린다.
 *  - 모든 단계 저장과 최종 커밋은 `lease_epoch`가 같고 `status=generating`일 때만 쓴다. 어긋나면 `LeaseLostError`(아무것도 쓰지 않는다).
 */

export class LeaseLostError extends Error {
  readonly code = 'LEASE_LOST';
  constructor() {
    super('lecture job lease was lost (lease_epoch mismatch)');
    this.name = 'LeaseLostError';
  }
}

export interface LeaseDeps {
  db: Db;
  clock: Clock;
}

export interface Lease {
  uid: string;
  date: KstDate;
  epoch: number;
  /** 마지막으로 읽거나 쓴 잡 문서. */
  job: LectureJob;
  /** 마지막 연장 시각(ms). */
  renewedAtMs: number;
}

export const LEASE_MS = LECTURE_LEASE_SEC * 1000;
export const HEARTBEAT_MS = LECTURE_HEARTBEAT_SEC * 1000;

export function parseJob(data: Record<string, unknown>): LectureJob {
  return LectureJobSchema.parse(data) as LectureJob;
}

export async function readJob(db: Pick<Db, 'get'>, uid: string, date: KstDate): Promise<LectureJob | null> {
  const data = await db.get(lectureJobDocPath(uid, date));
  return data === null ? null : parseJob(data);
}

export async function txReadJob(tx: DbTransaction, uid: string, date: KstDate): Promise<LectureJob | null> {
  const data = await tx.get(lectureJobDocPath(uid, date));
  return data === null ? null : parseJob(data);
}

/** 리스가 비어 있거나 지났는가(인수 가능). */
export function leaseExpired(job: Pick<LectureJob, 'lease_until'>, nowMs: number): boolean {
  return job.lease_until === null || job.lease_until.toMillis() <= nowMs;
}

/** `next_retry_at`이 아직 오지 않았는가. */
export function waitingForRetry(job: Pick<LectureJob, 'next_retry_at'>, nowMs: number): boolean {
  return job.next_retry_at !== null && job.next_retry_at.toMillis() > nowMs;
}

/**
 * 리스를 잡는다. 잡이 없거나, 다른 실행자의 리스가 살아 있거나, 재시도 시각 전이거나, `ready`·`failed`면 null.
 * 같은 트랜잭션 안에서 상태를 다시 읽으므로 두 실행자가 동시에 불러도 한쪽만 얻는다.
 */
export async function acquireLease(deps: LeaseDeps, uid: string, date: KstDate): Promise<Lease | null> {
  const path = lectureJobDocPath(uid, date);
  return deps.db.runTransaction(async (tx) => {
    const job = await txReadJob(tx, uid, date);
    const now = deps.clock.now();
    const nowMs = now.getTime();
    if (job === null || waitingForRetry(job, nowMs)) return null;
    if (job.status === 'pending') {
      assertTransition('SM-3', 'pending', 'generating', { lease_epoch_before: job.lease_epoch, lease_epoch_after: job.lease_epoch + 1 });
    } else if (job.status === 'generating' && leaseExpired(job, nowMs)) {
      assertTransition('SM-3', 'generating', 'generating', { lease_epoch_before: job.lease_epoch, lease_epoch_after: job.lease_epoch + 1 });
    } else {
      return null;
    }
    const patch = {
      status: 'generating' as const,
      lease_epoch: job.lease_epoch + 1,
      lease_until: Timestamp.fromMillis(nowMs + LEASE_MS),
      updated_at: Timestamp.fromDate(now),
    };
    txUpdateValidated(tx, LectureJobSchema, path, patch);
    return { uid, date, epoch: patch.lease_epoch, job: { ...job, ...patch }, renewedAtMs: nowMs };
  });
}

/** 펜싱 조건을 확인한다(트랜잭션 안, 읽기 단계). 어긋나면 LeaseLostError. */
export async function txAssertLease(tx: DbTransaction, lease: Pick<Lease, 'uid' | 'date' | 'epoch'>): Promise<LectureJob> {
  const job = await txReadJob(tx, lease.uid, lease.date);
  if (job === null || job.status !== 'generating' || job.lease_epoch !== lease.epoch) {
    throw new LeaseLostError();
  }
  return job;
}

/** 펜싱 저장 패치. `status`를 바꿀 때는 호출자가 먼저 `assertTransition('SM-3', …)`을 부른다. */
export type JobPatch = Partial<Omit<LectureJob, 'job_id' | 'uid' | 'date' | 'lease_epoch' | 'updated_at'>>;

/**
 * 펜싱 저장: `lease_epoch`가 같을 때만 `patch`를 쓰고 리스를 150초 연장한다(`renew=false`면 연장하지 않는다).
 * 성공하면 `lease.job`을 새 값으로 바꾼다.
 */
export async function fencedUpdate(deps: LeaseDeps, lease: Lease, patch: JobPatch, renew = true): Promise<LectureJob> {
  const path = lectureJobDocPath(lease.uid, lease.date);
  const next = await deps.db.runTransaction(async (tx) => {
    const job = await txAssertLease(tx, lease);
    const now = deps.clock.now();
    const full = {
      ...patch,
      ...(renew ? { lease_until: Timestamp.fromMillis(now.getTime() + LEASE_MS) } : {}),
      updated_at: Timestamp.fromDate(now),
    };
    txUpdateValidated(tx, LectureJobSchema, path, full);
    return { job: { ...job, ...full } as LectureJob, nowMs: now.getTime() };
  });
  lease.job = next.job;
  if (renew) lease.renewedAtMs = next.nowMs;
  return next.job;
}

/** 하트비트: 마지막 연장에서 60초가 지났으면 리스를 연장한다. 리스를 잃었으면 LeaseLostError. */
export async function heartbeat(deps: LeaseDeps, lease: Lease): Promise<void> {
  if (deps.clock.now().getTime() - lease.renewedAtMs >= HEARTBEAT_MS) {
    await fencedUpdate(deps, lease, {});
  }
}

/** 리스를 반납한다(`lease_until=null`). 같은 패치를 함께 쓴다. 반납 뒤에는 `next_retry_at`이 지나면 누구든 다시 잡는다. */
export async function releaseLease(deps: LeaseDeps, lease: Lease, patch: JobPatch = {}): Promise<LectureJob> {
  return fencedUpdate(deps, lease, { ...patch, lease_until: null }, false);
}
