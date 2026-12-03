import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import { CONSENT_VERSION } from '../../config/consent.js';
import { assertOwnedKeys, updateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { AccountSchema } from '../../lib/schema/index.js';
import type { Account } from '../../../shared/types/entities.js';
import { consentRequired } from './errors.js';
import { accountDocPath } from './paths.js';

const CONSENT_FIELDS = ['recording_consent_at', 'recording_consent_version'] as const;
type ConsentPatch = OwnedPatch<Account, (typeof CONSENT_FIELDS)[number]>;

async function writeConsent(db: Db, uid: string, patch: ConsentPatch): Promise<void> {
  assertOwnedKeys(patch, CONSENT_FIELDS);
  await updateValidated(db, AccountSchema, accountDocPath(uid), patch);
}

/**
 * 현재 동의 문구 판(CONSENT_VERSION)에 동의했는가. 철회(둘 다 null)했거나, 문구 판이 바뀌어 예전 판에 동의한 상태면 false.
 */
export function hasConsent(account: Pick<Account, 'recording_consent_at' | 'recording_consent_version'>): boolean {
  return account.recording_consent_at !== null && account.recording_consent_version === CONSENT_VERSION;
}

/**
 * 통화 API(S2-2 이후)가 시작 전에 부르는 동의 검사. 동의가 없으면 CONSENT_REQUIRED(403)를 던진다.
 */
export function assertConsent(account: Pick<Account, 'recording_consent_at' | 'recording_consent_version'>): void {
  if (!hasConsent(account)) {
    throw consentRequired();
  }
}

/** API-03: 동의 시각과 문구 판을 기록한다(쓰기 1건). */
export async function recordConsent(db: Db, clock: Clock, uid: string): Promise<void> {
  await writeConsent(db, uid, {
    recording_consent_at: Timestamp.fromDate(clock.now()),
    recording_consent_version: CONSENT_VERSION,
  });
}

/** API-04: 동의 철회. 두 필드를 null로 되돌린다(쓰기 1건, 철회 시각 필드는 없다). */
export async function withdrawConsent(db: Db, uid: string): Promise<void> {
  await writeConsent(db, uid, { recording_consent_at: null, recording_consent_version: null });
}
