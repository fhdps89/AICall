import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { GLOBAL_DAILY_COST_ALERT_USD } from '../../../server/config/caps.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import {
  checkDailyCostCap,
  dailyCostOf,
  loadDailyCostSources,
  overCostCap,
} from '../../../server/modules/cost/costAlert.js';
import { startRegeneration } from '../../../server/modules/lecture/regenerate.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { seedCall, seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { opsAlertPaths, postInternal, seedCounters } from '../../helpers/capFixtures.js';
import { seedJob } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
const at = (hhmm: string): Timestamp => Timestamp.fromDate(kstAt(DATE, hhmm));

/** real r1: 복기 끝난 통화 $20 + 강의 잡 $4.99 + 코치 $0.01 = $25.00. test t1: $100(합계에 넣지 않음). */
async function seedSpend(env: TestEnv): Promise<void> {
  await seedCallReadyAccount(env, { uid: 'r1', kind: 'real' });
  await seedCallReadyAccount(env, { uid: 't1', kind: 'test' });
  await seedCall(env, 'r1', { account_kind: 'real', status: 'reviewed', started_at: at('08:00'), live_cost_usd: 15, cost_usd: 20 });
  await seedJob(env, 'r1', DATE, ['m1'], { status: 'ready', stage: 'done', cost_usd: 4.99 });
  await seedCounters(env, 'r1', DATE, 'real', { coach_cost_usd: 0.01, lecture_success: 1, call_starts: 1 });
  await seedCall(env, 't1', { account_kind: 'test', status: 'reviewed', started_at: at('08:00'), live_cost_usd: 90, cost_usd: 90 });
  await seedJob(env, 't1', DATE, ['m2'], { status: 'ready', stage: 'done', cost_usd: 10 });
}

const costCapAlerts = (env: TestEnv): string[] => opsAlertPaths(env).filter((path) => path.includes('COST_CAP'));

describe('S5-3 acceptance 6: COST_CAP alert over $25 of real spend per day, no blocking', () => {
  it('the threshold is $25 and only strictly more alerts', () => {
    expect(GLOBAL_DAILY_COST_ALERT_USD).toBe(25);
    expect(overCostCap(25)).toBe(false);
    expect(overCostCap(20 + 4.99 + 0.01)).toBe(false); // 부동소수 오차(25.000000000000004)로 경보가 나지 않는다
    expect(overCostCap(25.01)).toBe(true);
  });

  it('$25.00 → no alert; $25.01 (a failed call adds $0.01) → exactly one alert; a second run adds nothing', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '12:00') });
    await seedSpend(env);
    const deps = { db: env.store, clock: env.clock, sink: (line: string) => void env.logs.push(line) };

    expect(await checkDailyCostCap(deps)).toEqual({ date: DATE, total_usd: 25, alerted: false });
    expect(costCapAlerts(env)).toEqual([]);

    // 첫 턴 전에 끊긴 실패 통화의 Live 원가도 들어간다.
    await seedCall(env, 'r1', { account_kind: 'real', status: 'failed', started_at: at('11:00'), live_cost_usd: 0.01 });
    expect(await checkDailyCostCap(deps)).toEqual({ date: DATE, total_usd: 25.01, alerted: true });
    expect(costCapAlerts(env)).toEqual([`ops_alerts/${DATE}_COST_CAP`]);
    expect(env.store.peek(`ops_alerts/${DATE}_COST_CAP`)).toMatchObject({ code: 'COST_CAP', account_kind: 'real', date: DATE });

    const writesBefore = env.store.writes.length;
    expect(await checkDailyCostCap(deps)).toEqual({ date: DATE, total_usd: 25.01, alerted: false });
    expect(costCapAlerts(env)).toHaveLength(1);
    expect(env.store.writes.length).toBe(writesBefore);
  });

  it('test account spend never counts: $100 of test spend alone raises nothing', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '12:00') });
    await seedSpend(env);
    const test = dailyCostOf(await loadDailyCostSources(env.store, DATE, 'test'));
    expect(test.total_usd).toBe(100);
    const real = dailyCostOf(await loadDailyCostSources(env.store, DATE, 'real'));
    expect(real).toEqual({ calls_usd: 20, lectures_usd: 4.99, coach_usd: 0.01, total_usd: 25 });
    await checkDailyCostCap({ db: env.store, clock: env.clock, sink: (line: string) => void env.logs.push(line) });
    expect(opsAlertPaths(env)).toEqual([]);
  });

  it('reviews/run checks the cost at its end; after the alert new calls (201) and lecture generation keep working', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '12:00') });
    await seedSpend(env);
    await seedCall(env, 'r1', { account_kind: 'real', status: 'reviewed', started_at: at('11:00'), live_cost_usd: 1, cost_usd: 1 });

    const run = await postInternal(env, '/internal/jobs/reviews/run');
    expect(run.status).toBe(200);
    expect(costCapAlerts(env)).toEqual([`ops_alerts/${DATE}_COST_CAP`]);
    expect((await postInternal(env, '/internal/jobs/reviews/run')).status).toBe(200);
    expect(costCapAlerts(env)).toHaveLength(1);

    const client = await env.authedRequest('r1');
    try {
      expect((await client.post('/api/calls', {})).status).toBe(201);
    } finally {
      await client.close();
    }
    await expect(startRegeneration(env.lectureDeps(), 'r1', DATE, 'real')).resolves.toMatchObject({ status: 'generating' });
  });

  it('calls are attributed to their start day and inactive accounts are skipped', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '12:00') });
    await seedCallReadyAccount(env, { uid: 'r1', kind: 'real' });
    await seedCallReadyAccount(env, { uid: 'r9', kind: 'real', status: 'disabled' });
    await seedCall(env, 'r1', { account_kind: 'real', status: 'reviewed', started_at: Timestamp.fromDate(kstAt('2026-12-03', '23:59')), cost_usd: 30 });
    await seedCall(env, 'r1', { account_kind: 'real', status: 'ended', started_at: at('23:58'), live_cost_usd: 2 });
    await seedCall(env, 'r9', { account_kind: 'real', status: 'reviewed', started_at: at('09:00'), cost_usd: 40 });
    expect(dailyCostOf(await loadDailyCostSources(env.store, DATE)).total_usd).toBe(2);
  });
});
