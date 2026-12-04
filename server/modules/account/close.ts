import { assertOwnedKeys, updateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { AccountSchema } from '../../lib/schema/index.js';
import type { Account } from '../../../shared/types/entities.js';
import { accountDocPath } from './paths.js';

const CLOSE_FIELDS = ['status', 'recording_consent_at', 'recording_consent_version'] as const;
type ClosePatch = OwnedPatch<Account, (typeof CLOSE_FIELDS)[number]>;

/**
 * API-06 계정 닫기(쓰기 1건, `[보완 확정안]` #11): `status='disabled'`, `recording_consent_at=null`.
 * 동의 철회(API-04)와 같은 모양이 되도록 문구 판(`recording_consent_version`)도 함께 비운다.
 * 문서는 지우지 않는다. 닫힌 계정은 세션 발급(API-01)과 모든 `/api`가 `403 ACCOUNT_DISABLED`로 막고,
 * 강의 잡·발송·통화 시작도 `disabled`를 건너뛴다. 같은 일을 두 번 해도 결과가 같다.
 */
export async function closeAccount(db: Db, uid: string): Promise<void> {
  const patch: ClosePatch = { status: 'disabled', recording_consent_at: null, recording_consent_version: null };
  assertOwnedKeys(patch, CLOSE_FIELDS);
  await updateValidated(db, AccountSchema, accountDocPath(uid), patch);
}
