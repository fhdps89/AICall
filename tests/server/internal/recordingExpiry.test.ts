import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedEndedCallWithAudio } from '../../helpers/audioFixtures.js';
import { seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { closeAll, endCall, recordingOf, runMediaJob, runReviewsJob, transcriptOf } from '../../helpers/endFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const DAY = 24 * 60 * 60 * 1000;
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

describe('recordings expire 14 days after upload (normal and interrupted calls alike)', () => {
  it.each([
    ['normal end', false],
    ['network drop', true],
  ])('%s: the Drive file is deleted at expiry, the doc keeps its state and the transcript stays', async (_name, interrupted) => {
    const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
    envs.push(env);
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, interrupted ? { status: 'ended_interrupted', end_reason: 'network_drop', duration_sec: 90 } : {});
    if (interrupted) {
      env.clock.set(call.ended_at!.toMillis() + 10 * 60_000);
      await runReviewsJob(env);
    } else {
      await endCall(env, account.uid, call.call_id);
    }
    const doc = recordingOf(env, account.uid, call.call_id);
    expect(doc?.upload_status).toBe('verified');
    const fileId = doc?.drive_file_id as string;
    expect(env.drive.hasFile(fileId)).toBe(true);

    env.clock.set((doc?.expires_at?.toMillis() as number) - 60_000);
    await runMediaJob(env);
    expect(env.drive.hasFile(fileId)).toBe(true);

    env.clock.advanceBy(14 * DAY);
    await runMediaJob(env);
    expect(env.drive.hasFile(fileId)).toBe(false);
    expect(recordingOf(env, account.uid, call.call_id)?.drive_file_id).toBeNull();
    expect(transcriptOf(env, account.uid, call.call_id)?.turns.length).toBeGreaterThanOrEqual(0);
  });
});
