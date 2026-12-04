import { Timestamp } from 'firebase-admin/firestore';
import { setValidated } from '../../server/lib/firestore.js';
import { UsageDailySchema } from '../../server/lib/schema/index.js';
import { usageDailyDocPath } from '../../server/modules/call/paths.js';
import type { AccountKind } from '../../shared/types/common.js';
import type { UsageDaily } from '../../shared/types/entities.js';
import type { TestEnv } from './createTestEnv.js';

/** 하루 사용량 문서를 통째로 심는다(지정하지 않은 카운터는 0). */
export async function seedCounters(env: TestEnv, uid: string, date: string, kind: AccountKind, fields: Partial<UsageDaily> = {}): Promise<void> {
  const doc: UsageDaily = {
    uid,
    date,
    account_kind: kind,
    call_sec_used: 0,
    call_sec_refunded: 0,
    call_starts: 0,
    lecture_success: 0,
    tts_sec_success: 0,
    tts_sec_failed: 0,
    coach_msgs: 0,
    coach_cost_usd: 0,
    cap_429_count: 0,
    updated_at: Timestamp.fromDate(env.clock.now()),
    ...fields,
  };
  await setValidated(env.store, UsageDailySchema, usageDailyDocPath(uid, date), doc);
}

/** 내부 API GET(비밀 헤더). */
export async function getInternal(env: TestEnv, path: string, secret: string | null = env.internalSecret): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  try {
    const response = await client.get(path, secret === null ? {} : { headers: { 'X-Internal-Secret': secret } });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

/** 내부 잡 POST(비밀 헤더). */
export async function postInternal(env: TestEnv, path: string, body: unknown = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  try {
    const response = await client.post(path, body, { headers: { 'X-Internal-Secret': env.internalSecret } });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

export function opsAlertPaths(env: TestEnv): string[] {
  return env.store.paths().filter((path) => path.startsWith('ops_alerts/'));
}
