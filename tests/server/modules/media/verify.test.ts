import { describe, expect, it } from 'vitest';
import { MockDriveStore, type MockDriveScenario } from '../../../../server/adapters/mock/mockDriveStore.js';
import { uploadMedia } from '../../../../server/modules/media/upload.js';
import { createTestEnv } from '../../../helpers/createTestEnv.js';
import { FAKE_AUDIO, FAKE_AUDIO_SHA256, auditRows, docsUnder, foreignWrites, makeDrive, opsAlertCodes } from '../../../helpers/mediaFixtures.js';

const NOW = '2026-12-02T19:30:00.000Z';
const input = {
  kind: 'lecture' as const,
  uid: 'u1',
  accountKind: 'test' as const,
  date: '2026-12-03',
  versionNo: 1,
  localPath: '/tmp/fake.mp3',
  bytes: FAKE_AUDIO.byteLength,
  sha256: FAKE_AUDIO_SHA256,
};

class TrashedAfterUpload extends MockDriveStore {
  async uploadResumable(...args: Parameters<MockDriveStore['uploadResumable']>): Promise<{ id: string; size: number }> {
    const uploaded = await super.uploadResumable(...args);
    this.trashFile(uploaded.id);
    return uploaded;
  }
}

describe('acceptance 2: a failed verification is deleted immediately (orphans 0, no public sharing)', () => {
  const cases: Array<[MockDriveScenario, string]> = [
    ['size_mismatch', 'size_mismatch'],
    ['sha256_mismatch', 'sha256_mismatch'],
    ['sha256_null', 'sha256_unavailable'], // DRIVE_VERIFY_SHA256_MODE='required': 값이 없으면 실패, 대체 검증 없음
    ['range_200', 'range_not_206'],
  ];
  for (const [scenario, reason] of cases) {
    it(`${scenario} -> ${reason}`, async () => {
      const env = createTestEnv({ now: NOW, drive: makeDrive({ scenario }) });
      const result = await uploadMedia(env.mediaDeps(), input);
      expect(result).toEqual({ status: 'failed', reason });
      // 고아 파일 0건: 올린 파일이 남아 있지 않다. 사용자 폴더에도 파일이 없다
      expect(env.drive.getStoredFileCount()).toBe(0);
      expect(env.drive.calls.filter((call) => call.method === 'deleteForever')).toHaveLength(1);
      const folderState = env.store.peek('system_state/drive') as { user_folders: { u1: { lectures_id: string } } };
      expect(await env.drive.listChildren(folderState.user_folders.u1.lectures_id)).toEqual([]);
      // 공개 권한 0건: 권한을 다루는 호출이 아예 없다
      expect(env.drive.calls.map((call) => String(call.method).toLowerCase()).some((method) => method.includes('permission'))).toBe(false);
      // 감사: 업로드 ok, 검증 fail(사유), 경보
      const rows = auditRows(env).map((row) => `${row.action}:${row.result}:${row.error ?? ''}`).sort();
      expect(rows).toEqual([`upload:ok:`, `verify:fail:${reason}`].sort());
      expect(opsAlertCodes(env)).toEqual(['DRIVE_VERIFY_FAILED']);
      // 메타(강의 문서)는 만들어지지 않는다
      expect(docsUnder(env, 'accounts/u1/lectures')).toEqual([]);
      expect(foreignWrites(env)).toEqual([]);
    });
  }

  it('a file already in the trash fails verification and is deleted for good', async () => {
    const drive = new TrashedAfterUpload({ readFile: async () => FAKE_AUDIO });
    const env = createTestEnv({ now: NOW, drive });
    expect(await uploadMedia(env.mediaDeps(), input)).toEqual({ status: 'failed', reason: 'trashed' });
    expect(drive.getStoredFileCount()).toBe(0);
  });

  it('if the immediate delete also fails, the file is recorded as an orphan: log + audit only, no new alert code', async () => {
    const drive = makeDrive({ scenario: 'size_mismatch' });
    drive.failNextDeletes(1);
    const env = createTestEnv({ now: NOW, drive });
    const result = await uploadMedia(env.mediaDeps(), input);
    expect(result).toEqual({ status: 'failed', reason: 'size_mismatch' });
    expect(drive.getStoredFileCount()).toBe(1);
    const rows = auditRows(env);
    expect(rows.some((row) => row.action === 'delete' && row.result === 'fail' && row.error === 'orphan_delete_failed')).toBe(true);
    expect(opsAlertCodes(env)).toEqual(['DRIVE_VERIFY_FAILED']); // 고아 파일용 경보 문서 없음 (ORPHAN_ALERT_CODE = null)
    const orphanLog = env.logs.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line.stage === 'media_orphan');
    expect(orphanLog).toMatchObject({ status: 'error', alert_code: null, reason: 'orphan_delete_failed' });
  });
});
