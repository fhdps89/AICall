import { describe, expect, it } from 'vitest';
import { DriveStoreError } from '../../../../server/adapters/drive/types.js';
import { MockDriveStore } from '../../../../server/adapters/mock/mockDriveStore.js';
import { MediaError } from '../../../../server/modules/media/errors.js';
import { checkQuota } from '../../../../server/modules/media/quota.js';
import { RATE_LIMIT_RETRY_DELAY_MS, buildDescription, uploadMedia } from '../../../../server/modules/media/upload.js';
import { createTestEnv } from '../../../helpers/createTestEnv.js';
import {
  FAKE_AUDIO,
  FAKE_AUDIO_SHA256,
  FAKE_CALL_ID,
  auditRows,
  foreignWrites,
  makeDrive,
  opsAlertCodes,
  seedUploadedLecture,
  seedUploadedRecording,
} from '../../../helpers/mediaFixtures.js';

const NOW = '2026-12-02T19:30:00.000Z'; // 2026-12-03 04:30 KST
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

class AuthFailDrive extends MockDriveStore {
  async uploadResumable(...args: Parameters<MockDriveStore['uploadResumable']>): Promise<{ id: string; size: number }> {
    this.calls.push({ method: 'uploadResumable', args });
    throw new DriveStoreError('auth_failed', 401, 'Mock 401');
  }
}

describe('uploadMedia', () => {
  it('uploads a lecture to the flat path, verifies it, and audits upload + verify', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    const result = await uploadMedia(env.mediaDeps(), input);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.drivePath).toBe('원콜V2/lectures/u1/2026-12-03_v1.mp3');
    expect(result.expiresAt.toISOString()).toBe('2026-12-16T19:00:00.000Z');
    expect(result.bytes).toBe(FAKE_AUDIO.byteLength);

    const uploadCall = env.drive.calls.find((call) => call.method === 'uploadResumable');
    const meta = (uploadCall?.args[1] ?? {}) as { name: string; mime: string; description: string; parentId: string };
    expect(meta.name).toBe('2026-12-03_v1.mp3');
    expect(meta.mime).toBe('audio/mpeg');
    const lines = meta.description.split('\n');
    expect(lines).toHaveLength(7);
    expect(lines).toEqual([
      'uid=u1',
      'date=2026-12-03',
      'kind=lecture',
      'bitrate_kbps=192',
      'sample_rate_hz=44100',
      `bytes=${FAKE_AUDIO.byteLength}`,
      `sha256=${FAKE_AUDIO_SHA256}`,
    ]);
    // 공개 권한·권한 호출 없음: 쓴 메서드는 DriveStore 인터페이스 안에서도 폴더·업로드·검증뿐
    const methods = new Set(env.drive.calls.map((call) => call.method));
    expect([...methods].sort()).toEqual(['ensureFolder', 'getMeta', 'readRange', 'uploadResumable']);
    expect(env.drive.getStoredFileCount()).toBe(1);

    const rows = auditRows(env);
    expect(rows.map((row) => `${row.action}:${row.result}`).sort()).toEqual(['upload:ok', 'verify:ok']);
    expect(rows.every((row) => row.drive_file_id === result.fileId && row.path === result.drivePath && row.actor === 'system')).toBe(true);
    expect(foreignWrites(env)).toEqual([]);
  });

  it('uploads a recording under recordings/{uid}', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    const result = await uploadMedia(env.mediaDeps(), {
      kind: 'recording',
      uid: 'u1',
      accountKind: 'test',
      date: '2026-12-03',
      callId: FAKE_CALL_ID,
      localPath: '/tmp/r.mp3',
      bytes: FAKE_AUDIO.byteLength,
      sha256: FAKE_AUDIO_SHA256,
    });
    expect(result.status === 'ok' && result.drivePath).toBe(`원콜V2/recordings/u1/2026-12-03_${FAKE_CALL_ID}.mp3`);
  });

  it('buildDescription carries the 7 items', () => {
    expect(buildDescription(input).split('\n').map((line) => line.split('=')[0])).toEqual([
      'uid', 'date', 'kind', 'bitrate_kbps', 'sample_rate_hz', 'bytes', 'sha256',
    ]);
  });

  it('commits owned lecture fields only and leaves script_text alone', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    const doc = env.store.peek('accounts/u1/lectures/2026-12-03') as Record<string, unknown>;
    expect(doc.drive_file_id).toBe(ok.fileId);
    expect(doc.drive_path).toBe(ok.drivePath);
    expect(doc.playable).toBe(true);
    expect((doc.expires_at as { toMillis(): number }).toMillis()).toBe(ok.expiresAt.getTime());
    expect(doc.script_text).toBe('FAKE_SCRIPT_TEXT_KEPT_AFTER_EXPIRY');
    const update = env.store.writes.filter((write) => write.op === 'update' && write.path.includes('/lectures/'));
    expect(update).toHaveLength(1);
    expect(Object.keys(update[0]?.data ?? {}).sort()).toEqual(
      ['drive_file_id', 'drive_path', 'drive_uploaded_at', 'drive_verified_at', 'expires_at', 'playable'],
    );
  });

  it('commits a verified recording', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    const ok = await seedUploadedRecording(env, 'u1', FAKE_CALL_ID, '2026-12-03');
    const doc = env.store.peek(`accounts/u1/calls/${FAKE_CALL_ID}/recording/main`) as Record<string, unknown>;
    expect(doc.upload_status).toBe('verified');
    expect(doc.drive_file_id).toBe(ok.fileId);
    expect(doc.next_retry_at).toBeNull();
    expect(foreignWrites(env)).toEqual([]);
  });

  it('rejects bad hash, zero or oversized files without touching the drive', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    expect(await uploadMedia(env.mediaDeps(), { ...input, sha256: 'xyz' })).toEqual({ status: 'failed', reason: 'invalid_input' });
    expect(await uploadMedia(env.mediaDeps(), { ...input, bytes: 0 })).toEqual({ status: 'failed', reason: 'invalid_input' });
    expect(await uploadMedia(env.mediaDeps(), { ...input, bytes: 15 * 1024 * 1024 + 1 })).toEqual({ status: 'failed', reason: 'too_large' });
    expect(env.drive.calls).toEqual([]);
    expect(auditRows(env)).toHaveLength(3);
  });

  it('429/403 rate limit over the in-request budget defers with next_retry_at, no alert', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ createError: 429 }) });
    const result = await uploadMedia(env.mediaDeps(), input);
    expect(result).toEqual({ status: 'deferred', nextRetryAt: new Date(env.clock.now().getTime() + RATE_LIMIT_RETRY_DELAY_MS) });
    expect(opsAlertCodes(env)).toEqual([]);
    expect(auditRows(env)).toMatchObject([{ action: 'upload', result: 'fail', error: 'drive_rate_limited_budget_exceeded_429' }]);
    expect(env.drive.getStoredFileCount()).toBe(0);
  });

  it('other drive errors fail the upload with DRIVE_UPLOAD_FAILED (once per date)', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive({ createError: 403 }) });
    expect(await uploadMedia(env.mediaDeps(), input)).toEqual({ status: 'failed', reason: 'upload_error' });
    expect(await uploadMedia(env.mediaDeps(), input)).toEqual({ status: 'failed', reason: 'upload_error' });
    expect(opsAlertCodes(env)).toEqual(['DRIVE_UPLOAD_FAILED']);
  });

  it('refresh token failure blocks upload and the playback proxy with DRIVE_AUTH_FAILED until a quota check succeeds', async () => {
    const env = createTestEnv({ now: NOW, drive: new AuthFailDrive({ readFile: async () => FAKE_AUDIO }) });
    expect(await uploadMedia(env.mediaDeps(), input)).toEqual({ status: 'failed', reason: 'drive_auth_failed' });
    expect(env.driveGuard.blocked).toBe(true);
    expect(opsAlertCodes(env)).toEqual(['DRIVE_AUTH_FAILED']);
    const calls = env.drive.calls.length;
    await expect(uploadMedia(env.mediaDeps(), input)).rejects.toMatchObject({ name: 'MediaError', code: 'DRIVE_AUTH_FAILED' });
    expect(env.drive.calls).toHaveLength(calls); // 막힌 동안 드라이브에 나가지 않는다

    const { readPlaybackRange } = await import('../../../../server/modules/media/proxy.js');
    await expect(readPlaybackRange(env.mediaDeps(), 'f1', { start: 0, end: 9 })).rejects.toBeInstanceOf(MediaError);

    // 갱신이 다시 되면(쿼터 확인 성공) 풀린다
    expect((await checkQuota(env.mediaDeps())).status).toBe('ok');
    expect(env.driveGuard.blocked).toBe(false);
  });
});
