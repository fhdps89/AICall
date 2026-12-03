import { describe, expect, it } from 'vitest';
import { countDeleteFailures } from '../../../../server/modules/media/audit.js';
import { deleteDriveFile } from '../../../../server/modules/media/remove.js';
import { createTestEnv } from '../../../helpers/createTestEnv.js';
import { auditRows, foreignWrites, makeDrive, opsAlertCodes, seedUploadedLecture } from '../../../helpers/mediaFixtures.js';

const NOW = '2026-12-02T19:30:00.000Z';

async function setup(): Promise<{ env: ReturnType<typeof createTestEnv>; target: Parameters<typeof deleteDriveFile>[1] }> {
  const env = createTestEnv({ now: NOW, drive: makeDrive() });
  const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
  return { env, target: { uid: 'u1', accountKind: 'test', kind: 'lecture', path: ok.drivePath, fileId: ok.fileId } };
}

describe('acceptance 4: DRIVE_DELETE_FAILED after 3 delete failures, once', () => {
  it('raises nothing for failures 1-2, one alert at the 3rd, never a second one', async () => {
    const { env, target } = await setup();
    env.drive.failNextDeletes(4);
    const outcomes = [];
    for (let i = 0; i < 4; i += 1) {
      outcomes.push(await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' }));
      if (i < 2) {
        expect(opsAlertCodes(env)).toEqual([]);
      }
    }
    expect(outcomes).toEqual([
      { status: 'failed', failCount: 1, alerted: false },
      { status: 'failed', failCount: 2, alerted: false },
      { status: 'failed', failCount: 3, alerted: true },
      { status: 'failed', failCount: 4, alerted: false },
    ]);
    expect(opsAlertCodes(env)).toEqual(['DRIVE_DELETE_FAILED']);
    expect(await countDeleteFailures(env.store, target.fileId)).toBe(4);
    expect(env.drive.hasFile(target.fileId)).toBe(true);
    // 다음 호출(드라이브가 회복)은 성공하고 감사에 ok 한 건이 더해진다
    expect(await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' })).toEqual({ status: 'deleted' });
    expect(env.drive.hasFile(target.fileId)).toBe(false);
    expect(auditRows(env).filter((row) => row.action === 'delete' && row.result === 'ok')).toHaveLength(1);
    expect(foreignWrites(env)).toEqual([]);
  });

  it('counts failures per file, not across files', async () => {
    const { env, target } = await setup();
    const second = await seedUploadedLecture(env, 'u1', '2026-12-04', { seedAccount: false });
    env.drive.failNextDeletes(4);
    for (let i = 0; i < 2; i += 1) {
      await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' });
      await deleteDriveFile(env.mediaDeps(), { ...target, fileId: second.fileId, path: second.drivePath }, { successAction: 'delete' });
    }
    expect(opsAlertCodes(env)).toEqual([]);
  });

  it('403/429 delete failures are failures too and do not leak messages into the audit', async () => {
    const { env, target } = await setup();
    env.drive.failNextDeletes(1, 429);
    await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' });
    const row = auditRows(env).find((candidate) => candidate.result === 'fail' && candidate.action === 'delete');
    expect(row?.error).toBe('drive_rate_limited_budget_exceeded_429');
  });
});

describe('delete edge cases', () => {
  it('a file already gone from the drive counts as deleted (idempotent retry)', async () => {
    const { env, target } = await setup();
    await env.drive.deleteForever(target.fileId);
    expect(await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' })).toEqual({ status: 'already_gone' });
    expect(auditRows(env).some((row) => row.action === 'delete' && row.result === 'ok' && row.error === 'already_gone')).toBe(true);
  });

  it('a file already in the trash is deleted for good', async () => {
    const { env, target } = await setup();
    expect(env.drive.trashFile(target.fileId)).toBe(true);
    expect(await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' })).toEqual({ status: 'deleted' });
    expect(env.drive.getStoredFileCount()).toBe(0);
  });

  it('auth rejection while deleting turns on the guard and raises DRIVE_AUTH_FAILED', async () => {
    const { env, target } = await setup();
    env.drive.deleteForever = async () => {
      const { DriveStoreError } = await import('../../../../server/adapters/drive/types.js');
      throw new DriveStoreError('auth_failed', 401, 'x');
    };
    const outcome = await deleteDriveFile(env.mediaDeps(), target, { successAction: 'delete' });
    expect(outcome.status).toBe('failed');
    expect(env.driveGuard.blocked).toBe(true);
    expect(opsAlertCodes(env)).toEqual(['DRIVE_AUTH_FAILED']);
  });
});
