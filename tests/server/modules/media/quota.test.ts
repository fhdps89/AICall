import { describe, expect, it } from 'vitest';
import { checkQuota } from '../../../../server/modules/media/quota.js';
import { createTestEnv } from '../../../helpers/createTestEnv.js';
import { docsUnder, makeDrive, opsAlertCodes } from '../../../helpers/mediaFixtures.js';

const NOW = '2026-12-02T19:30:00.000Z'; // 2026-12-03 04:30 KST

describe('acceptance 3: QUOTA_90 once per date', () => {
  it('usage >= 90% writes one QUOTA_90 document even when checked twice the same day', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ quota: { usage: 95, limit: 100 } }) });
    const first = await checkQuota(env.mediaDeps());
    expect(first).toMatchObject({ status: 'ok', usage: 95, limit: 100, alerted: true });
    const second = await checkQuota(env.mediaDeps());
    expect(second).toMatchObject({ status: 'ok', alerted: false });
    const alerts = docsUnder(env, 'ops_alerts');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ code: 'QUOTA_90', date: '2026-12-03', account_kind: 'real' });
    expect(env.store.paths()).toContain('ops_alerts/2026-12-03_QUOTA_90');
    expect(String(alerts[0]?.detail)).toBe('usage_pct=95');
  });

  it('the next KST date gets its own document', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ quota: { usage: 95, limit: 100 } }) });
    await checkQuota(env.mediaDeps());
    env.clock.advanceBy(24 * 60 * 60 * 1000);
    expect(await checkQuota(env.mediaDeps())).toMatchObject({ alerted: true });
    expect(docsUnder(env, 'ops_alerts')).toHaveLength(2);
  });

  it('exactly 90% alerts, just under does not', async () => {
    const at = createTestEnv({ now: NOW, drive: makeDrive({ quota: { usage: 90, limit: 100 } }) });
    expect((await checkQuota(at.mediaDeps())).status === 'ok').toBe(true);
    expect(opsAlertCodes(at)).toEqual(['QUOTA_90']);
    const under = createTestEnv({ now: NOW, drive: makeDrive({ quota: { usage: 89, limit: 100 } }) });
    await checkQuota(under.mediaDeps());
    expect(opsAlertCodes(under)).toEqual([]);
  });
});

describe('quota edge cases', () => {
  it('no limit (unlimited account): no alert, ratio null', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ quota: { usage: 10 ** 15, limit: null } }) });
    expect(await checkQuota(env.mediaDeps())).toEqual({ status: 'ok', usage: 10 ** 15, limit: null, ratio: null, alerted: false });
    expect(opsAlertCodes(env)).toEqual([]);
  });

  it('a zero limit is treated as no limit (no division by zero)', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ quota: { usage: 5, limit: 0 } }) });
    expect(await checkQuota(env.mediaDeps())).toMatchObject({ status: 'ok', ratio: null, alerted: false });
  });

  it('a transient drive error is reported as unavailable without alert or guard change', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ quotaError: 429 }) });
    expect(await checkQuota(env.mediaDeps())).toEqual({ status: 'unavailable' });
    expect(env.driveGuard.blocked).toBe(false);
    expect(opsAlertCodes(env)).toEqual([]);
  });

  it('a refresh-token failure blocks the drive and raises DRIVE_AUTH_FAILED', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ quotaError: 401 }) });
    expect(await checkQuota(env.mediaDeps())).toEqual({ status: 'auth_failed' });
    expect(env.driveGuard.blocked).toBe(true);
    expect(opsAlertCodes(env)).toEqual(['DRIVE_AUTH_FAILED']);
    // 로그에 비밀 이름·값이 없다
    expect(env.logs.join('\n')).not.toMatch(/token|secret/i);
  });
});
