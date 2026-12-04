import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { DAILY_CAP_TABLE } from '../../../server/config/caps.js';
import { setValidated } from '../../../server/lib/firestore.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import { UsageDailySchema } from '../../../server/lib/schema/index.js';
import { admitCoachMessage } from '../../../server/modules/caps/coach.js';
import { CAP_COUNTERS, capBucketOf, capLimitsFor } from '../../../server/modules/caps/buckets.js';
import { callStartCap, coachMessageCap, lectureGenerateCap } from '../../../server/modules/caps/limits.js';
import { usageDailyDocPath } from '../../../server/modules/call/paths.js';
import { startRegeneration } from '../../../server/modules/lecture/regenerate.js';
import type { AccountKind } from '../../../shared/types/common.js';
import type { UsageDaily } from '../../../shared/types/entities.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { readUsageDoc, seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { seedJob } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
const clients: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

/** 한 계정의 오늘 카운터를 그 버킷 상한까지 다 채운다. */
async function exhaust(env: TestEnv, uid: string, kind: AccountKind): Promise<void> {
  const limits = capLimitsFor(kind);
  const doc: UsageDaily = {
    uid,
    date: DATE,
    account_kind: kind,
    call_sec_used: limits.call_sec,
    call_sec_refunded: 0,
    call_starts: limits.call_starts,
    lecture_success: limits.lecture_success,
    tts_sec_success: limits.tts_sec_success,
    tts_sec_failed: limits.tts_sec_failed,
    coach_msgs: limits.coach_msgs,
    coach_cost_usd: 0,
    cap_429_count: 0,
    updated_at: Timestamp.fromDate(env.clock.now()),
  };
  await setValidated(env.store, UsageDailySchema, usageDailyDocPath(uid, DATE), doc);
}

describe('S5-3 acceptance 1: real and test buckets are separate', () => {
  it('the bucket is the account kind and each bucket reads its own column of the §6.3 table', () => {
    expect(capBucketOf('real')).toBe('real');
    expect(capBucketOf('test')).toBe('test');
    expect(capLimitsFor('real')).toEqual({
      call_sec: 600,
      call_starts: 8,
      lecture_success: 2,
      tts_sec_success: 1200,
      tts_sec_failed: 600,
      coach_msgs: 40,
    });
    expect(capLimitsFor('test')).toEqual({
      call_sec: 1800,
      call_starts: 8,
      lecture_success: 5,
      tts_sec_success: 3000,
      tts_sec_failed: 600,
      coach_msgs: 40,
    });
    expect(CAP_COUNTERS.sort()).toEqual(Object.keys(DAILY_CAP_TABLE).sort());
  });

  it('a test account that used every cap is rejected, while a fresh real account passes every check', () => {
    const limits = capLimitsFor('test');
    const spent = {
      call_sec_used: limits.call_sec,
      call_sec_refunded: 0,
      call_starts: limits.call_starts,
      lecture_success: limits.lecture_success,
      tts_sec_success: limits.tts_sec_success,
      tts_sec_failed: limits.tts_sec_failed,
      coach_msgs: limits.coach_msgs,
    };
    expect(callStartCap('test', spent)).toBe('CAP_CALL_SEC');
    expect(lectureGenerateCap('test', spent)).toBe('CAP_LECTURE');
    expect(coachMessageCap('test', spent)).toBe('CAP_COACH');
    expect(callStartCap('real', null)).toBeNull();
    expect(lectureGenerateCap('real', null)).toBeNull();
    expect(coachMessageCap('real', null)).toBeNull();
  });

  it('end to end: with a test account fully spent, a real account can still start a call, regenerate a lecture and send a coach message', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '09:00') });
    const tester = await seedCallReadyAccount(env, { uid: 'tester', kind: 'test' });
    const real = await seedCallReadyAccount(env, { uid: 'real1', kind: 'real' });
    await exhaust(env, tester.uid, 'test');
    await seedJob(env, tester.uid, DATE, ['m1'], { status: 'ready', stage: 'done' });
    await seedJob(env, real.uid, DATE, ['m2'], { status: 'ready', stage: 'done' });

    const testClient = await env.authedRequest(tester.uid);
    const realClient = await env.authedRequest(real.uid);
    clients.push(testClient, realClient);

    const testCall = await testClient.post('/api/calls', {});
    expect(testCall.status).toBe(429);
    expect(await testCall.json()).toMatchObject({ error: 'CAP_CALL_SEC' });
    const testRegen = await testClient.post(`/api/lectures/${DATE}/regenerate`, { confirm: true });
    expect(testRegen.status).toBe(429);
    expect(await testRegen.json()).toMatchObject({ error: 'CAP_LECTURE' });
    await expect(admitCoachMessage({ db: env.store, clock: env.clock }, tester)).rejects.toMatchObject({ code: 'CAP_COACH', httpStatus: 429 });

    const realCall = await realClient.post('/api/calls', {});
    expect(realCall.status).toBe(201);
    const job = await startRegeneration(env.lectureDeps(), real.uid, DATE, 'real');
    expect(job.status).toBe('generating');
    await admitCoachMessage({ db: env.store, clock: env.clock }, real);

    expect(await readUsageDoc(env, real.uid, DATE)).toMatchObject({ call_starts: 1, coach_msgs: 1, cap_429_count: 0, account_kind: 'real' });
    expect(await readUsageDoc(env, tester.uid, DATE)).toMatchObject({ call_starts: 8, coach_msgs: 40, cap_429_count: 3, account_kind: 'test' });
  });
});
