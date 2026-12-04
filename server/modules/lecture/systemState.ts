import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { SystemStateSchema } from '../../lib/schema/index.js';
import type { SystemState } from '../../../shared/types/entities.js';

/** E-17 `system_state/main`. `last_internal_run_at`은 LectureModule, `maintenance`는 운영 헬퍼 소유(§2.4). */
export const SYSTEM_STATE_MAIN = 'system_state/main';

export interface InternalRunMark {
  /** 유지보수 모드였는가(true면 호출 쪽이 503으로 끝낸다). */
  maintenance: boolean;
}

type RunMarkKeys = 'last_internal_run_at' | 'updated_at';

/**
 * `/internal/jobs/*` 호출마다 `SystemState.last_internal_run_at`을 지금으로 갱신하고 유지보수 여부를 돌려준다(읽기 1 + 쓰기 1, 한 트랜잭션).
 * 문서가 아직 없으면(첫 호출) `maintenance=false` 기본값으로 만든다. 이미 있으면 `maintenance`는 건드리지 않는다(운영 헬퍼 소유).
 */
export async function markInternalRun(db: Db, clock: Clock): Promise<InternalRunMark> {
  return db.runTransaction(async (tx) => {
    const current = await tx.get(SYSTEM_STATE_MAIN);
    const now = Timestamp.fromDate(clock.now());
    if (current === null) {
      const doc: SystemState = { last_internal_run_at: now, maintenance: false, updated_at: now };
      txCreateValidated(tx, SystemStateSchema, SYSTEM_STATE_MAIN, doc);
      return { maintenance: false };
    }
    const patch: OwnedPatch<SystemState, RunMarkKeys> = { last_internal_run_at: now, updated_at: now };
    assertOwnedKeys(patch, ['last_internal_run_at', 'updated_at']);
    txUpdateValidated(tx, SystemStateSchema, SYSTEM_STATE_MAIN, patch);
    return { maintenance: current.maintenance === true };
  });
}
