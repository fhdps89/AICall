import { afterEach, describe, expect, it } from 'vitest';
import { TEST_ALERTS_ENABLED } from '../../../server/config/caps.js';
import { raiseOpsAlert } from '../../../server/internal/opsAlerts.js';
import { parseSince, type OpsAlertView } from '../../../server/internal/alerts.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';

const DATE = '2026-12-04';
const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function getAlerts(env: TestEnv, query = '', secret: string | null = env.internalSecret): Promise<{ status: number; json: { alerts?: OpsAlertView[] } }> {
  const client = await env.anonymousRequest();
  open.push(client);
  const response = await client.get(`/internal/alerts${query}`, { headers: secret === null ? {} : { 'X-Internal-Secret': secret } });
  return { status: response.status, json: (await response.json()) as { alerts?: OpsAlertView[] } };
}

describe('S4-2 API-46 GET /internal/alerts', () => {
  it('returns alerts created since the given time in creation order, with key and account kind, and writes nothing', async () => {
    const env = createTestEnv({ now: kstAt('2026-12-03', '23:00') });
    await raiseOpsAlert(env.store, env.clock, 'QUOTA_90', 'real', 'yesterday');
    env.clock.set(kstAt(DATE, '04:10'));
    await raiseOpsAlert(env.store, env.clock, 'LECTURE_FAILED', 'real', 'uid=abcd1234 reason=STAGE_ATTEMPTS');
    env.clock.set(kstAt(DATE, '04:20'));
    await raiseOpsAlert(env.store, env.clock, 'LECTURE_FAILED', 'test', 'uid=ffff0000 reason=TTS_FAILED_CAP');
    env.clock.set(kstAt(DATE, '07:15'));
    const writesBefore = env.store.writes.length;

    // 기본값은 오늘 00:00 KST부터.
    const today = await getAlerts(env);
    expect(today.status).toBe(200);
    expect(today.json.alerts).toEqual([
      {
        key: `${DATE}_LECTURE_FAILED`,
        date: DATE,
        code: 'LECTURE_FAILED',
        account_kind: 'real',
        detail: 'uid=abcd1234 reason=STAGE_ATTEMPTS',
        created_at: kstAt(DATE, '04:10').toISOString(),
      },
      {
        key: `${DATE}_TEST_LECTURE_FAILED`,
        date: DATE,
        code: 'LECTURE_FAILED',
        account_kind: 'test',
        detail: 'uid=ffff0000 reason=TTS_FAILED_CAP',
        created_at: kstAt(DATE, '04:20').toISOString(),
      },
    ]);

    // since: KST 날짜와 ISO 시각을 모두 받는다.
    expect((await getAlerts(env, '?since=2026-12-03')).json.alerts?.map((alert) => alert.key)).toEqual([
      '2026-12-03_QUOTA_90',
      `${DATE}_LECTURE_FAILED`,
      `${DATE}_TEST_LECTURE_FAILED`,
    ]);
    const sinceIso = encodeURIComponent(kstAt(DATE, '04:15').toISOString());
    expect((await getAlerts(env, `?since=${sinceIso}`)).json.alerts?.map((alert) => alert.key)).toEqual([`${DATE}_TEST_LECTURE_FAILED`]);

    expect(env.store.writes.length).toBe(writesBefore);
    expect(env.store.peek('system_state/main')).toBeNull();
  });

  it('test-account alerts are on during S4–S6 (TEST_ALERTS_ENABLED) and keep their own {date}_TEST_{code} key', async () => {
    expect(TEST_ALERTS_ENABLED).toBe(true);
    const env = createTestEnv({ now: kstAt(DATE, '07:15') });
    expect(await raiseOpsAlert(env.store, env.clock, 'DELIVERY_MISSED', 'test', 'count=1')).toEqual({ key: `${DATE}_TEST_DELIVERY_MISSED`, created: true });
    expect(await raiseOpsAlert(env.store, env.clock, 'DELIVERY_MISSED', 'test', 'count=2')).toEqual({ key: `${DATE}_TEST_DELIVERY_MISSED`, created: false });
    expect((await getAlerts(env)).json.alerts).toEqual([expect.objectContaining({ account_kind: 'test', code: 'DELIVERY_MISSED', detail: 'count=1' })]);
  });

  it('is 404 without the right secret and 400 for a bad since or extra parameter', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '07:15') });
    expect((await getAlerts(env, '', null)).status).toBe(404);
    expect((await getAlerts(env, '', 'wrong')).status).toBe(404);
    expect((await getAlerts(env, '?since=yesterday')).status).toBe(400);
    expect((await getAlerts(env, '?since=2026-02-30')).status).toBe(400);
    expect((await getAlerts(env, '?limit=5')).status).toBe(400);
  });

  it('parseSince: date → that day 00:00 KST, ISO with offset, nothing → today 00:00 KST', () => {
    const now = kstAt(DATE, '10:00');
    expect(parseSince(undefined, now)?.toISOString()).toBe(kstAt(DATE, '00:00').toISOString());
    expect(parseSince('2026-12-01', now)?.toISOString()).toBe(kstAt('2026-12-01', '00:00').toISOString());
    expect(parseSince('2026-12-04T07:15:00+09:00', now)?.toISOString()).toBe(kstAt(DATE, '07:15').toISOString());
    expect(parseSince('12345', now)).toBeNull();
  });
});
