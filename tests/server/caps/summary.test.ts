import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { kstAt } from '../../../server/lib/kstDate.js';
import { readDailySummary } from '../../../server/internal/summary.js';
import type { CallSession } from '../../../shared/types/entities.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { readUsageDoc, seedCall, seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { getInternal, opsAlertPaths, seedCounters } from '../../helpers/capFixtures.js';
import { seedPushLecture } from '../../helpers/pushFixtures.js';

const DATE = '2026-12-04';
const NEXT = '2026-12-05';
const clients: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

const at = (date: string, hhmm: string): Timestamp => Timestamp.fromDate(kstAt(date, hhmm));

async function call(env: TestEnv, uid: string, kind: 'real' | 'test', startedAt: Timestamp, overrides: Partial<CallSession>): Promise<void> {
  await seedCall(env, uid, { account_kind: kind, started_at: startedAt, created_at: startedAt, ...overrides });
}

/** real r1·r2, test t1의 하루. r1은 상한 429를 세 번 맞는다(시작 2번 + 강의 1번). */
async function seedDay(env: TestEnv): Promise<void> {
  const r1 = await seedCallReadyAccount(env, { uid: 'r1', kind: 'real' });
  await seedCallReadyAccount(env, { uid: 'r2', kind: 'real' });
  await seedCallReadyAccount(env, { uid: 't1', kind: 'test' });
  await seedPushLecture(env, 'r1', { seedAccount: false, date: DATE, lecture: { delivery_skipped: 'no_subscription' } });
  await seedPushLecture(env, 'r2', { seedAccount: false, date: DATE });
  await seedPushLecture(env, 't1', { seedAccount: false, date: DATE, lecture: { delivery_skipped: 'no_subscription' } });
  await seedCounters(env, 'r1', DATE, 'real', { call_starts: 8, lecture_success: 2, coach_cost_usd: 0.03 });
  await seedCounters(env, 't1', DATE, 'test', { cap_429_count: 5, coach_cost_usd: 1 });

  await call(env, 'r1', 'real', at(DATE, '08:00'), { status: 'reviewed', cost_usd: 0.5, live_cost_usd: 0.4, retrieval_missed: true });
  await call(env, 'r1', 'real', at(DATE, '09:00'), { status: 'failed', live_cost_usd: 0.1 }); // 원가만, 통화 수에는 없음
  await call(env, 'r1', 'real', at(DATE, '10:00'), { status: 'ended_interrupted', live_cost_usd: 0.2 });
  await call(env, 'r2', 'real', at('2026-12-03', '23:59'), { status: 'reviewed', cost_usd: 7 }); // 전날 시작
  // 자정을 걸친 통화: D 23:58 시작, D+1 00:05 종료 → D에 귀속.
  await call(env, 'r2', 'real', at(DATE, '23:58'), { status: 'ended', live_cost_usd: 0.25, ended_at: at(NEXT, '00:05') });
  await call(env, 't1', 'test', at(DATE, '11:00'), { status: 'reviewed', cost_usd: 9, retrieval_missed: true });

  // r1의 9번째·10번째 시작과 세 번째 강의는 429.
  const client = await env.authedRequest(r1.uid);
  clients.push(client);
  expect((await client.post('/api/calls', {})).status).toBe(429);
  expect((await client.post('/api/calls', {})).status).toBe(429);
  expect((await client.post(`/api/lectures/${DATE}/regenerate`, { confirm: true })).status).toBe(429);
}

describe('S5-3 acceptance 4: personal 429s create no ops alert and only show up as a count in the daily summary', () => {
  it('three 429s → ops_alerts 0, usage cap_429_count 3, summary cap_429_count 3', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '21:00') });
    await seedDay(env);
    expect(opsAlertPaths(env)).toEqual([]);
    expect(await readUsageDoc(env, 'r1', DATE)).toMatchObject({ cap_429_count: 3, call_starts: 8, lecture_success: 2 });
    const summary = await getInternal(env, `/internal/summary?date=${DATE}`);
    expect(summary.status).toBe(200);
    expect(summary.json.cap_429_count).toBe(3);
    expect(opsAlertPaths(env)).toEqual([]);
  });
});

describe('API-51 GET /internal/summary', () => {
  it('counts real calls, 429s, no-subscription lectures, missed retrievals and cost for the day (test accounts excluded)', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '21:00') });
    await seedDay(env);
    env.clock.set(kstAt(NEXT, '00:30'));
    const summary = await getInternal(env, `/internal/summary?date=${DATE}`);
    expect(summary).toEqual({
      status: 200,
      json: {
        date: DATE,
        kind: 'real',
        calls: 3, // reviewed + ended_interrupted + 자정 걸친 ended (failed·전날 통화 제외)
        cap_429_count: 3,
        no_subscription_count: 1,
        retrieval_missed_count: 1,
        cost_usd: 1.08, // 0.5 + 0.1 + 0.2 + 0.25 + 코치 0.03 (강의 잡 원가 0)
      },
    });
    // 자정을 걸친 통화는 다음 날 요약에 들어가지 않는다.
    expect((await getInternal(env, `/internal/summary?date=${NEXT}`)).json).toMatchObject({ calls: 0, cost_usd: 0 });
  });

  it('kind=test reports the test bucket separately', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '21:00') });
    await seedDay(env);
    expect((await getInternal(env, `/internal/summary?date=${DATE}&kind=test`)).json).toEqual({
      date: DATE,
      kind: 'test',
      calls: 1,
      cap_429_count: 5,
      no_subscription_count: 1,
      retrieval_missed_count: 1,
      cost_usd: 10,
    });
  });

  it('defaults to today (KST), writes nothing, rejects a bad query with 400 and hides itself without the secret (404)', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '21:00') });
    await seedDay(env);
    const writesBefore = env.store.writes.length;
    const today = await getInternal(env, '/internal/summary');
    expect(today.json).toMatchObject({ date: DATE, kind: 'real', cap_429_count: 3 });
    expect((await getInternal(env, '/internal/summary?date=2026-13-01')).status).toBe(400);
    expect((await getInternal(env, '/internal/summary?foo=1')).status).toBe(400);
    expect((await getInternal(env, '/internal/summary', null)).status).toBe(404);
    expect((await getInternal(env, '/internal/summary', 'wrong-secret-value-000000000000000')).status).toBe(404);
    expect(env.store.writes.length).toBe(writesBefore);
  });

  it('a day with no accounts or usage is all zeros', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '21:00') });
    expect(await readDailySummary(env.store, DATE)).toEqual({
      date: DATE,
      kind: 'real',
      calls: 0,
      cap_429_count: 0,
      no_subscription_count: 0,
      retrieval_missed_count: 0,
      cost_usd: 0,
    });
  });
});
