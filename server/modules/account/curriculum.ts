import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import { assertOwnedKeys, updateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { AccountSchema } from '../../lib/schema/index.js';
import type { CurriculumId } from '../../../shared/types/common.js';
import type { Account } from '../../../shared/types/entities.js';
import { accountDocPath } from './paths.js';

const SWITCH_FIELDS = ['active_curriculum', 'active_curriculum_changed_at'] as const;
type SwitchPatch = OwnedPatch<Account, (typeof SWITCH_FIELDS)[number]>;

/**
 * API-05: 활성 목록 전환. active_curriculum과 active_curriculum_changed_at만 쓴다(쓰기 1건).
 * 다른 목록의 Progress·Plan은 건드리지 않는다. 이미 그 목록이 활성이면 쓰지 않는다(false).
 */
export async function switchCurriculum(db: Db, clock: Clock, account: Account, next: CurriculumId): Promise<boolean> {
  if (account.active_curriculum === next) {
    return false;
  }
  const patch: SwitchPatch = { active_curriculum: next, active_curriculum_changed_at: Timestamp.fromDate(clock.now()) };
  assertOwnedKeys(patch, SWITCH_FIELDS);
  await updateValidated(db, AccountSchema, accountDocPath(account.uid), patch);
  return true;
}
