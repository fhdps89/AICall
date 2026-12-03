import { afterEach, describe, expect, it } from 'vitest';
import { TtsError } from '../../../server/adapters/tts.js';
import { createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { runLectureJob } from '../../../server/modules/lecture/runner.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { fitTtsLength, jobDoc, lectureDoc, opsAlertDocs, seedMaterials, seedUsage, setKst, usageDoc } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
let env: TestEnv;
afterEach(() => env.dispose());

async function prepare(kind: 'real' | 'test', failedSec: number | null): Promise<string> {
  env = createTestEnv();
  setKst(env, DATE, '04:05');
  const account = await env.seedAccount({ kind });
  await seedMaterials(env, account.uid, 2, DATE);
  if (failedSec !== null) await seedUsage(env, account.uid, DATE, kind, { tts_sec_failed: failedSec });
  await createJobForUser(env.lectureDeps(), account.uid, DATE);
  fitTtsLength(env, account.uid, DATE, 365);
  return account.uid;
}

describe('S4-1 failed-synthesis cap (acceptance 9)', () => {
  it('599 s already failed: synthesis still runs and a clean lecture adds only to tts_sec_success', async () => {
    const uid = await prepare('real', 599);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(usageDoc(env, uid, DATE)).toMatchObject({ tts_sec_failed: 599, tts_sec_success: 365, lecture_success: 1 });
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(0);
  }, 30_000);

  it.each([600, 601])('%s s already failed: no synthesis, failed(TTS_FAILED_CAP) and one LECTURE_FAILED', async (seconds) => {
    const uid = await prepare('real', seconds);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    expect(env.tts.calls).toHaveLength(0);
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed', last_error: 'TTS_FAILED_CAP', lease_until: null });
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(1);
    expect(usageDoc(env, uid, DATE)).toMatchObject({ tts_sec_success: 0, lecture_success: 0 });
    expect(lectureDoc(env, uid, DATE)).toBeNull();
  });

  it('discarded seconds of a failed attempt go to tts_sec_failed only; crossing 600 stops retries', async () => {
    const uid = await prepare('test', 590);
    env.tts.configure({
      ...env.tts.settings,
      beforeReturn: (call) => {
        if (call.index === 2) throw new TtsError('TTS_FAILED');
      },
    });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    const usage = usageDoc(env, uid, DATE) as Record<string, number>;
    expect(usage.tts_sec_failed).toBeGreaterThanOrEqual(600);
    expect(usage.tts_sec_success).toBe(0);
    expect(usage.lecture_success).toBe(0);
    // 첫 시도에서 상한에 닿아 두 번째 시도는 없다.
    expect(env.tts.calls).toHaveLength(3);
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed', last_error: 'TTS_FAILED_CAP', stage_attempts: 1 });
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(1);
  });

  it('transient failures are not counted as stage attempts or success, but their discarded seconds are failed seconds', async () => {
    const uid = await prepare('real', null);
    let once = true;
    env.tts.configure({
      ...env.tts.settings,
      beforeReturn: (call) => {
        if (call.index === 1 && once) {
          once = false;
          throw new TtsError('STEP_TIMEOUT');
        }
      },
    });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    const failedAfterTimeout = Number(usageDoc(env, uid, DATE)?.tts_sec_failed);
    expect(failedAfterTimeout).toBeGreaterThan(0);
    expect(failedAfterTimeout).toBeLessThan(365);
    expect(usageDoc(env, uid, DATE)).toMatchObject({ tts_sec_success: 0, lecture_success: 0 });
    env.clock.advanceBy(10 * 60_000);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(usageDoc(env, uid, DATE)).toMatchObject({ tts_sec_failed: failedAfterTimeout, tts_sec_success: 365, lecture_success: 1 });
  }, 30_000);
});
