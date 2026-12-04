import { Timestamp } from 'firebase-admin/firestore';
import type { PlanChange } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, txUpdateValidated, type Db } from '../../lib/firestore.js';
import { PlanChangeSchema } from '../../lib/schema/index.js';
import { alreadyDecided, changeNotFound } from './errors.js';
import { planChangeDocPath } from './paths.js';

export const PLAN_CHANGE_REJECT_FIELDS = ['status', 'decided_at'] as const;

/**
 * API-33 거절(쓰기 1건: PlanChange `rejected`만, Plan 쓰기 0). 대기 상태가 아니면(이미 승인·거절·되돌림) 409.
 * 거절은 만료와 상관없이 받는다(카드를 닫는 것이라 Plan에 영향이 없다).
 */
export async function rejectPlanChange(deps: { db: Db; clock: Clock }, uid: string, changeId: string): Promise<PlanChange> {
  return deps.db.runTransaction(async (tx) => {
    const raw = await tx.get(planChangeDocPath(uid, changeId));
    if (raw === null) throw changeNotFound();
    const change = PlanChangeSchema.parse(raw) as PlanChange;
    if (change.uid !== uid) throw changeNotFound();
    if (change.status !== 'proposed') throw alreadyDecided();
    const patch = { status: 'rejected' as const, decided_at: Timestamp.fromDate(deps.clock.now()) };
    assertOwnedKeys(patch, PLAN_CHANGE_REJECT_FIELDS);
    txUpdateValidated(tx, PlanChangeSchema, planChangeDocPath(uid, changeId), patch);
    return { ...change, ...patch };
  });
}
