import { Timestamp } from 'firebase-admin/firestore';
import type { PushSubscription } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import type { PushTarget } from '../../adapters/pushSender.js';
import { assertOwnedKeys, setValidated, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { pushSubKey } from '../../lib/keys.js';
import { PushSubscriptionSchema } from '../../lib/schema/index.js';
import { accountDocPath } from './paths.js';

/** E-03 accounts/{uid}/push_subs (AccountModule 소유, §2.4). */
export function pushSubsCollectionPath(uid: string): string {
  return `${accountDocPath(uid)}/push_subs`;
}

/** accounts/{uid}/push_subs/{sha256(endpoint)}. 같은 endpoint는 늘 같은 문서다. */
export function pushSubDocPath(uid: string, endpoint: string): string {
  return `${pushSubsCollectionPath(uid)}/${pushSubKey(endpoint)}`;
}

export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  ua: string;
}

export interface ActivePushSubscription extends PushTarget {
  key: string;
}

const PUSH_SUB_FIELDS = ['endpoint', 'p256dh', 'auth', 'ua', 'created_at', 'last_ok_at', 'status'] as const;

/**
 * API-29 저장. 문서 키는 sha256(endpoint)이고 통째로 덮어쓴다(쓰기 1, 읽기 0).
 * 같은 기기가 다시 구독하면 같은 문서가 새 키·`active`로 바뀌고, 소멸(`gone`) 표시도 풀린다.
 */
export async function saveSubscription(db: Db, clock: Clock, uid: string, input: PushSubscriptionInput): Promise<void> {
  const doc: PushSubscription = {
    endpoint: input.endpoint,
    p256dh: input.p256dh,
    auth: input.auth,
    ua: input.ua,
    created_at: Timestamp.fromDate(clock.now()),
    last_ok_at: null,
    status: 'active',
  };
  assertOwnedKeys(doc, PUSH_SUB_FIELDS);
  await setValidated(db, PushSubscriptionSchema, pushSubDocPath(uid, input.endpoint), doc);
}

/** API-30 해지: 그 endpoint 문서를 지운다(없어도 성공, 쓰기 1). 지운 뒤에는 발송 대상 질의에 잡히지 않는다. */
export async function removeSubscription(db: Db, uid: string, endpoint: string): Promise<void> {
  await db.delete(pushSubDocPath(uid, endpoint));
}

/** 발송 대상 구독: `status='active'`인 것만(단일 필드 동등 질의 1번). */
export async function listActiveSubscriptions(db: Db, uid: string): Promise<ActivePushSubscription[]> {
  const rows = await db.list(pushSubsCollectionPath(uid), { field: 'status', op: '==', value: 'active' });
  return rows.map((row) => ({
    key: row.id,
    endpoint: String(row.data.endpoint),
    p256dh: String(row.data.p256dh),
    auth: String(row.data.auth),
  }));
}

type PushResultKeys = 'status' | 'last_ok_at';

/**
 * 발송 결과 기록. `ok`면 `last_ok_at`, `gone`(404·410)이면 `status='gone'`.
 * 트랜잭션 안에서 다시 읽어, 그사이 해지(문서 삭제)됐거나 다른 키로 재구독됐으면(키가 바뀜) 쓰지 않는다.
 */
export async function recordPushResult(
  db: Db,
  clock: Clock,
  uid: string,
  sub: Pick<ActivePushSubscription, 'endpoint' | 'p256dh' | 'auth'>,
  outcome: 'ok' | 'gone',
): Promise<boolean> {
  const path = pushSubDocPath(uid, sub.endpoint);
  return db.runTransaction(async (tx) => {
    const current = await tx.get(path);
    if (current === null || current.p256dh !== sub.p256dh || current.auth !== sub.auth) return false;
    const patch: OwnedPatch<PushSubscription, PushResultKeys> =
      outcome === 'ok' ? { last_ok_at: Timestamp.fromDate(clock.now()) } : { status: 'gone' };
    assertOwnedKeys(patch, ['status', 'last_ok_at']);
    txUpdateValidated(tx, PushSubscriptionSchema, path, patch);
    return true;
  });
}
