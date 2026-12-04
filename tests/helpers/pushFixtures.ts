import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind } from '../../shared/types/common.js';
import type { DailyLecture } from '../../shared/types/entities.js';
import { createValidated } from '../../server/lib/firestore.js';
import { pushSubKey } from '../../server/lib/keys.js';
import { DailyLectureSchema } from '../../server/lib/schema/index.js';
import { saveSubscription } from '../../server/modules/account/pushSubs.js';
import { lectureDocPath } from '../../server/modules/lecture/paths.js';
import type { TestEnv } from './createTestEnv.js';
import { seedJob } from './lectureFixtures.js';
import { makeLecture } from './mediaFixtures.js';

/** S5-1 시험 날짜(KST). */
export const PUSH_DATE = '2026-12-04';

export const endpointFor = (uid: string, device: number): string => `https://push.example.test/${uid}/device-${device}`;

/** 가짜 구독 키(실제 키 아님). */
export function fakeKeys(seed: string): { p256dh: string; auth: string } {
  return { p256dh: `P256DH_${seed}`, auth: `AUTH_${seed}` };
}

/** 계정 + 그날 강의 잡 + 그날 DailyLecture(`playable` 지정). */
export async function seedPushLecture(
  env: TestEnv,
  uid: string,
  options: { kind?: AccountKind; playable?: boolean; lecture?: Partial<DailyLecture>; date?: string; seedAccount?: boolean; status?: 'active' | 'disabled' } = {},
): Promise<void> {
  const date = options.date ?? PUSH_DATE;
  if (options.seedAccount !== false) await env.seedAccount({ uid, kind: options.kind ?? 'test', ...(options.status ? { status: options.status } : {}) });
  await seedJob(env, uid, date, [], { status: 'ready', stage: 'done' });
  await createValidated(
    env.store,
    DailyLectureSchema,
    lectureDocPath(uid, date),
    makeLecture(uid, date, {
      playable: options.playable ?? true,
      drive_file_id: options.playable === false ? null : `file-${uid}`,
      ...(options.lecture ?? {}),
    }),
  );
}

/** 계정과 강의 잡만(재생 가능한 강의 문서 없음, 생성 중·실패 상황). */
export async function seedJobOnly(env: TestEnv, uid: string, kind: AccountKind = 'test', date: string = PUSH_DATE): Promise<void> {
  await env.seedAccount({ uid, kind });
  await seedJob(env, uid, date, [], { status: 'failed' });
}

/** 구독을 모듈 함수로 바로 심는다(API 경로는 subscription.test.ts가 따로 확인). */
export async function seedSubscription(env: TestEnv, uid: string, device: number): Promise<string> {
  const endpoint = endpointFor(uid, device);
  await saveSubscription(env.store, env.clock, uid, { endpoint, ...fakeKeys(`${uid}-${device}`), ua: 'test-ua' });
  return endpoint;
}

export function subDoc(env: TestEnv, uid: string, endpoint: string): Record<string, unknown> | null {
  return (env.store.peek(`accounts/${uid}/push_subs/${pushSubKey(endpoint)}`) as Record<string, unknown> | undefined) ?? null;
}

export function lectureOf(env: TestEnv, uid: string, date: string = PUSH_DATE): Record<string, unknown> {
  return env.store.peek(lectureDocPath(uid, date)) as Record<string, unknown>;
}

/** 그날 강의를 지금 시각으로 재생 가능하게 만든다(07:00 이후 늦게 준비된 강의). */
export async function makePlayable(env: TestEnv, uid: string, date: string = PUSH_DATE): Promise<void> {
  await env.store.update(lectureDocPath(uid, date), { playable: true, drive_file_id: `file-${uid}`, drive_verified_at: Timestamp.fromDate(env.clock.now()) });
}

/** API-44를 부른다. */
export async function postDeliveriesRun(env: TestEnv, body: unknown = {}, secret: string | null = env.internalSecret): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  try {
    const response = await client.post('/internal/jobs/deliveries/run', body, secret === null ? {} : { headers: { 'X-Internal-Secret': secret } });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

export function opsAlertKeys(env: TestEnv): string[] {
  return env.store.paths().filter((path) => path.startsWith('ops_alerts/')).map((path) => path.slice('ops_alerts/'.length));
}
