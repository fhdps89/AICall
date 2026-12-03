import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { breakReviewCommit, seedEndedCallWithAudio } from '../../helpers/audioFixtures.js';
import { readCall, seedCall, seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { bufferExists, closeAll, endCall, runReviewsJob, transcriptOf } from '../../helpers/endFixtures.js';
import { opsAlertCodes } from '../../helpers/mediaFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const NOW = '2026-12-03T01:00:00.000Z';
const MIN = 60_000;
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: NOW });
  envs.push(env);
  return env;
};

describe('acceptance 4: an interrupted call is reviewed only after 10 minutes', () => {
  it('not processed at 9:59, processed at 10:00; the recording is already up before the review', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, {
      status: 'ended_interrupted',
      end_reason: 'network_drop',
      duration_sec: 90,
    });
    const endedAt = call.ended_at as Timestamp;
    env.clock.set(endedAt.toMillis() + 10 * MIN - 1000);
    expect(await runReviewsJob(env)).toEqual({ remaining: 0, processed: 0 });
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('ended_interrupted');
    expect(env.stt.calls).toHaveLength(0);

    env.clock.set(endedAt.toMillis() + 10 * MIN);
    expect(await runReviewsJob(env)).toEqual({ remaining: 0, processed: 1 });
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: false });
    expect(env.stt.calls).toHaveLength(1);
    expect(await runReviewsJob(env)).toEqual({ remaining: 0, processed: 0 });
  });

  it('an interrupted call with no material still becomes reviewed(qualified=false)', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const endedAt = Timestamp.fromDate(env.clock.now());
    const call = await seedCall(env, account.uid, { status: 'ended_interrupted', end_reason: 'network_drop', started_at: endedAt, ended_at: endedAt, duration_sec: 20 });
    env.clock.advanceBy(10 * MIN);
    await runReviewsJob(env);
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: false, user_turns: 0 });
    expect(transcriptOf(env, account.uid, call.call_id)).toMatchObject({ source: 'live_fallback', turns: [] });
  });

  it('a normal ended call that /end did not finish is picked up by the next run', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    expect(await runReviewsJob(env)).toEqual({ remaining: 0, processed: 1 });
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: true });
  });
});

describe('acceptance 8: concurrent /end and reviews/run make exactly one transition', () => {
  it('one STT call, one transcript, one reviewed transition; the loser is a no-op', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    const [first, second, jobResult] = await Promise.all([
      endCall(env, account.uid, call.call_id),
      endCall(env, account.uid, call.call_id),
      runReviewsJob(env),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(jobResult).toHaveProperty('processed');
    expect(env.stt.calls).toHaveLength(1);
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed' });
    expect(env.store.paths().filter((path) => path.endsWith('/transcript/main'))).toHaveLength(1);
    expect(env.drive.getStoredFileCount()).toBe(1);
  });
});

describe('review commit failure retries at +10/+20/+30 minutes, then alerts', () => {
  it('keeps the buffer between attempts, never calls STT twice, and raises REVIEW_COMMIT_FAILED after the 4th failure', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    const commit = breakReviewCommit(env);

    expect((await endCall(env, account.uid, call.call_id)).json).toEqual({ review: 'pending' });
    expect(commit.failures).toBe(1);

    env.clock.advanceBy(10 * MIN - 1000);
    await runReviewsJob(env);
    expect(commit.failures).toBe(1); // 아직 때가 아니다
    env.clock.advanceBy(1000);
    await runReviewsJob(env);
    expect(commit.failures).toBe(2);

    env.clock.advanceBy(20 * MIN - 1000);
    await runReviewsJob(env);
    expect(commit.failures).toBe(2);
    env.clock.advanceBy(1000);
    await runReviewsJob(env);
    expect(commit.failures).toBe(3);
    expect(opsAlertCodes(env)).not.toContain('REVIEW_COMMIT_FAILED');

    env.clock.advanceBy(30 * MIN);
    await runReviewsJob(env);
    expect(commit.failures).toBe(4);
    expect(opsAlertCodes(env)).toContain('REVIEW_COMMIT_FAILED');
    expect(bufferExists(env, call.call_id)).toBe(true);
    expect(env.stt.calls).toHaveLength(1); // STT 결과는 캐시되어 다시 부르지 않는다

    // 최종 실패 뒤에는 더 시도하지 않는다.
    env.clock.advanceBy(60 * MIN);
    await runReviewsJob(env);
    expect(commit.failures).toBe(4);
  });

  it('recovers on a later attempt without a second STT call', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    const commit = breakReviewCommit(env);
    await endCall(env, account.uid, call.call_id);
    commit.restore();
    env.clock.advanceBy(10 * MIN);
    await runReviewsJob(env);
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('reviewed');
    expect(env.stt.calls).toHaveLength(1);
    expect(bufferExists(env, call.call_id)).toBe(false);
  });
});
