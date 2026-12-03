import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedEndedCallWithAudio } from '../../../helpers/audioFixtures.js';
import { readCall, seedCallReadyAccount } from '../../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../../helpers/createTestEnv.js';
import { bufferExists, closeAll, endCall, FlakyDrive, recordingOf, runMediaJob } from '../../../helpers/endFixtures.js';
import { opsAlertCodes } from '../../../helpers/mediaFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const MIN = 60_000;
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

async function pendingRecording() {
  const drive = new FlakyDrive();
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z', drive });
  envs.push(env);
  const account = await seedCallReadyAccount(env);
  const call = await seedEndedCallWithAudio(env, account.uid);
  await endCall(env, account.uid, call.call_id);
  return { env, drive, account, call };
}

describe('acceptance 2: an upload failure never blocks the review', () => {
  it('review is committed while the recording is upload_pending with expires_at still null', async () => {
    const { env, account, call } = await pendingRecording();
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed' });
    expect(recordingOf(env, account.uid, call.call_id)).toMatchObject({ upload_status: 'upload_pending', upload_attempts: 1, drive_file_id: null, expires_at: null });
    expect(recordingOf(env, account.uid, call.call_id)?.next_retry_at).not.toBeNull();
    expect(env.stt.calls).toHaveLength(1);
  });

  it('media/run waits for next_retry_at, retries, and verifies once the drive recovers (expires_at starts then)', async () => {
    const { env, drive, account, call } = await pendingRecording();
    await runMediaJob(env);
    expect(drive.uploads).toBe(1); // 10분이 안 지났다
    env.clock.advanceBy(10 * MIN);
    await runMediaJob(env);
    expect(drive.uploads).toBe(2);
    expect(recordingOf(env, account.uid, call.call_id)).toMatchObject({ upload_status: 'upload_pending', upload_attempts: 2 });

    drive.failing = false;
    env.clock.advanceBy(10 * MIN);
    await runMediaJob(env);
    const doc = recordingOf(env, account.uid, call.call_id);
    expect(doc).toMatchObject({ upload_status: 'verified', upload_attempts: 3 });
    expect(doc?.expires_at?.toMillis()).toBeGreaterThan(env.clock.now().getTime());
    expect(bufferExists(env, call.call_id)).toBe(false);
  });

  it('gives up at the 15th failed attempt: upload_failed + DRIVE_UPLOAD_FAILED, and the buffer is kept', async () => {
    const { env, account, call } = await pendingRecording();
    for (let i = 0; i < 20 && recordingOf(env, account.uid, call.call_id)?.upload_status === 'upload_pending'; i += 1) {
      env.clock.advanceBy(10 * MIN);
      await runMediaJob(env);
    }
    expect(recordingOf(env, account.uid, call.call_id)).toMatchObject({ upload_status: 'upload_failed', upload_attempts: 15, next_retry_at: null });
    expect(opsAlertCodes(env)).toContain('DRIVE_UPLOAD_FAILED');
    expect(bufferExists(env, call.call_id)).toBe(true);
    // 끝난 뒤에는 더 올리지 않는다.
    const before = (env.drive as FlakyDrive).uploads;
    env.clock.advanceBy(10 * MIN);
    await runMediaJob(env);
    expect((env.drive as FlakyDrive).uploads).toBe(before);
  });

  it('gives up after 24 hours even before 15 attempts', async () => {
    const { env, account, call } = await pendingRecording();
    env.clock.advanceBy(24 * 60 * MIN + MIN);
    await runMediaJob(env);
    expect(recordingOf(env, account.uid, call.call_id)).toMatchObject({ upload_status: 'upload_failed', upload_attempts: 2 });
    expect(opsAlertCodes(env)).toContain('DRIVE_UPLOAD_FAILED');
  });
});
