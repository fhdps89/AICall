import { readdirSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { TtsError } from '../../../server/adapters/tts.js';
import { createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { runLectureJob } from '../../../server/modules/lecture/runner.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import {
  FlakyUploadDrive,
  defaultLectureGenerate,
  fitTtsLength,
  jobDoc,
  lectureDoc,
  opsAlertDocs,
  seedMaterials,
  seedUsage,
  setKst,
  usageDoc,
} from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
let env: TestEnv;
afterEach(() => env.dispose());

async function prepare(options: { drive?: FlakyUploadDrive; materials?: number; at?: string } = {}): Promise<string> {
  env = createTestEnv(options.drive ? { drive: options.drive } : {});
  setKst(env, DATE, options.at ?? '04:05');
  const account = await env.seedAccount({ kind: 'real' });
  await seedMaterials(env, account.uid, options.materials ?? 2, DATE);
  expect(await createJobForUser(env.lectureDeps(), account.uid, DATE)).toBe('created');
  fitTtsLength(env, account.uid, DATE, 365);
  return account.uid;
}

const scriptCalls = (): number => env.lectureLlm.generateJsonCalls.filter((call) => call.role === 'lecture_script').length;

describe('S4-1 runner: idempotent resume (acceptance 2)', () => {
  it('a TTS segment timeout retries from tts, not script, and the transient failure is not counted', async () => {
    const uid = await prepare();
    let failed = false;
    env.tts.configure({
      ...env.tts.settings,
      beforeReturn: (call) => {
        if (call.index === 3 && !failed) {
          failed = true;
          throw new TtsError('STEP_TIMEOUT');
        }
      },
    });
    const first = await runLectureJob(env.lectureDeps(), uid, DATE);
    expect(first.outcome).toBe('retry_later');
    const job = jobDoc(env, uid, DATE);
    expect(job).toMatchObject({ status: 'generating', stage: 'tts', stage_attempts: 0, last_error: 'STEP_TIMEOUT', lease_until: null });
    expect(job.next_retry_at?.toMillis()).toBe(env.clock.now().getTime() + 10 * 60_000);
    // 실패 전까지 받은 조각 3개(0·1·2)는 폐기 초로만 센다.
    const partial = env.tts.calls.slice(0, 3).reduce((sum, call) => sum + Array.from(call.req.text).length, 0);
    expect(Number(usageDoc(env, uid, DATE)?.tts_sec_failed)).toBeGreaterThan(0);
    expect(partial).toBeGreaterThan(0);
    expect(scriptCalls()).toBe(1);

    // 쿨다운 전에는 잡지 않는다.
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('skipped');
    env.clock.advanceBy(10 * 60_000);
    const second = await runLectureJob(env.lectureDeps(), uid, DATE);
    expect(second.outcome).toBe('ready');
    expect(scriptCalls()).toBe(1);
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'ready', stage: 'done' });
  }, 30_000);

  it('rate limiting (429) is also transient', async () => {
    const uid = await prepare();
    let failed = false;
    env.tts.configure({
      ...env.tts.settings,
      beforeReturn: () => {
        if (!failed) {
          failed = true;
          throw Object.assign(new Error('quota'), { status: 429 });
        }
      },
    });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ stage_attempts: 0, last_error: 'RATE_LIMITED' });
  });

  it('when the local mp3 is gone before an upload retry, TTS runs again from the saved script_text', async () => {
    const drive = new FlakyUploadDrive();
    drive.uploadFailures = 1;
    const uid = await prepare({ drive });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ stage: 'tts', upload_attempts: 1, last_error: 'UPLOAD_upload_error' });
    const savedScript = jobDoc(env, uid, DATE).script_text;
    const ttsCallsBefore = env.tts.calls.length;
    const failedBefore = Number(usageDoc(env, uid, DATE)?.tts_sec_failed ?? 0);
    // 로컬 파일을 지운다(박스 재시작 등).
    const dir = env.lectureDeps().audioStore.dir;
    for (const name of readdirSync(dir)) rmSync(`${dir}/${name}`);
    env.clock.advanceBy(10 * 60_000);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(env.tts.calls.length).toBe(ttsCallsBefore * 2);
    expect(scriptCalls()).toBe(1);
    expect(lectureDoc(env, uid, DATE)?.script_text).toBe(savedScript);
    expect(jobDoc(env, uid, DATE).upload_attempts).toBe(2);
    // 잃은 파일을 다시 합성한 초(조각 합, 무음 제외 ≈ 365초보다 조금 적다)는 실패 합성 초에 한 번만 더한다.
    const resynthSec = Number(usageDoc(env, uid, DATE)?.tts_sec_failed) - failedBefore;
    expect(resynthSec).toBeGreaterThan(355);
    expect(resynthSec).toBeLessThanOrEqual(365);
    // 커밋된 최종 초는 성공 초에도 들어간다(정상).
    expect(Number(usageDoc(env, uid, DATE)?.tts_sec_success)).toBeCloseTo(365, 0);
  }, 30_000);

  it('a lost-file re-synthesis that pushes failed seconds to 600 stops with failed(TTS_FAILED_CAP)', async () => {
    const drive = new FlakyUploadDrive();
    drive.uploadFailures = 1;
    const uid = await prepare({ drive });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    await seedUsage(env, uid, DATE, 'real', { tts_sec_failed: 590 });
    const dir = env.lectureDeps().audioStore.dir;
    for (const name of readdirSync(dir)) rmSync(`${dir}/${name}`);
    env.clock.advanceBy(10 * 60_000);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed', last_error: 'TTS_FAILED_CAP' });
    expect(Number(usageDoc(env, uid, DATE)?.tts_sec_failed)).toBeGreaterThanOrEqual(600);
    expect(lectureDoc(env, uid, DATE)).toBeNull();
    expect(drive.getStoredFileCount()).toBe(0);
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(1);
  }, 30_000);

  it('an upload retry with the local file intact re-uploads without synthesizing again', async () => {
    const drive = new FlakyUploadDrive();
    drive.uploadFailures = 1;
    const uid = await prepare({ drive });
    await runLectureJob(env.lectureDeps(), uid, DATE);
    const ttsCalls = env.tts.calls.length;
    env.clock.advanceBy(10 * 60_000);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(env.tts.calls.length).toBe(ttsCalls);
  }, 30_000);
});

describe('S4-1 runner: stage attempts (acceptance 8)', () => {
  it('three failed script attempts end in failed with exactly one LECTURE_FAILED alert', async () => {
    const uid = await prepare();
    env.lectureLlm.setGenerateJson(() => {
      throw new Error('model down');
    });
    const result = await runLectureJob(env.lectureDeps(), uid, DATE);
    expect(result.outcome).toBe('failed');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed', stage: 'script', stage_attempts: 3, last_error: 'SCRIPT_FAILED', lease_until: null });
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(1);
    expect(lectureDoc(env, uid, DATE)).toBeNull();
    expect(env.tts.calls).toHaveLength(0);
  });

  it('three non-transient TTS failures end in failed; the attempt count includes the first try', async () => {
    const uid = await prepare();
    env.tts.configure({
      ...env.tts.settings,
      beforeReturn: () => {
        throw new Error('bad request');
      },
    });
    const result = await runLectureJob(env.lectureDeps(), uid, DATE);
    expect(result.outcome).toBe('failed');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed', stage: 'tts', stage_attempts: 3, last_error: 'TTS_FAILED' });
    expect(env.tts.calls).toHaveLength(3);
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(1);
  });

  it('a segment shorter than half its expected length is a silence/missing failure', async () => {
    const uid = await prepare();
    env.tts.configure({ ...env.tts.settings, durationFor: (call) => (call.index === 0 ? 0.1 : 1) });
    const result = await runLectureJob(env.lectureDeps(), uid, DATE);
    expect(jobDoc(env, uid, DATE).last_error).toBe('NO_AUDIO');
    expect(result.outcome).toBe('failed');
  });
});

describe('S4-1 runner: upload retries (edges)', () => {
  it('auto job: an upload retry after 06:30 KST ends in failed(upload_attempts_exhausted)', async () => {
    const drive = new FlakyUploadDrive();
    drive.uploadFailures = 1;
    const uid = await prepare({ drive, at: '06:25' });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    setKst(env, DATE, '06:35');
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed', last_error: 'UPLOAD_DEADLINE_PASSED' });
    expect(opsAlertDocs(env, 'LECTURE_FAILED')).toHaveLength(1);
  }, 30_000);

  it('the 15th failed upload is the last one', async () => {
    const drive = new FlakyUploadDrive();
    drive.uploadFailures = 100;
    const uid = await prepare({ drive, at: '04:00' });
    for (let i = 0; i < 15; i += 1) {
      expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
      env.clock.advanceBy(10 * 60_000);
    }
    expect(jobDoc(env, uid, DATE).upload_attempts).toBe(15);
    // 15회째가 06:20 시도라 마감 전이다. 16번째 기회는 상한으로 끝난다.
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'failed' });
  }, 60_000);

  it('ffprobe-free sanity: the lecture is a 192k mp3 within 360..370 seconds', async () => {
    const uid = await prepare();
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    const lecture = lectureDoc(env, uid, DATE) as Record<string, number>;
    expect(lecture.audio_bitrate_kbps).toBe(192);
    expect(lecture.audio_sample_rate_hz).toBe(44100);
    expect(lecture.audio_duration_sec).toBeGreaterThanOrEqual(360);
    expect(lecture.audio_duration_sec).toBeLessThanOrEqual(370);
  }, 30_000);
});

describe('S4-1 runner: LLM 429 and timeouts in script/quiz are transient', () => {
  it.each([
    ['script', 'HTTP 429', () => Object.assign(new Error('quota'), { status: 429 }), 'RATE_LIMITED'],
    ['script', 'timeout', () => Object.assign(new Error('slow'), { name: 'TimeoutError' }), 'STEP_TIMEOUT'],
    ['quiz', 'HTTP 429', () => Object.assign(new Error('quota'), { status: 429 }), 'RATE_LIMITED'],
    ['quiz', 'abort', () => Object.assign(new Error('aborted'), { name: 'AbortError' }), 'STEP_TIMEOUT'],
    // 어댑터가 감싼 오류도 cause를 따라가 가려낸다.
    ['quiz', 'wrapped 429', () => new Error('generateJson request failed', { cause: Object.assign(new Error('q'), { status: 429 }) }), 'RATE_LIMITED'],
  ] as const)('%s %s → 10 min cooldown, no attempt counted, no inner retry', async (stage, _label, makeError, code) => {
    const uid = await prepare();
    const role = stage === 'script' ? 'lecture_script' : 'lecture_quiz';
    let thrown = 0;
    env.lectureLlm.setGenerateJson((request) => {
      if (request.role === role && thrown === 0) {
        thrown += 1;
        throw makeError();
      }
      return defaultLectureGenerate(request);
    });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    const job = jobDoc(env, uid, DATE);
    expect(job).toMatchObject({ status: 'generating', stage, stage_attempts: 0, last_error: code, lease_until: null });
    expect(job.next_retry_at?.toMillis()).toBe(env.clock.now().getTime() + 10 * 60_000);
    // 안쪽 재시도 없이 바로 멈췄다.
    expect(env.lectureLlm.generateJsonCalls.filter((call) => call.role === role)).toHaveLength(1);
    expect(env.tts.calls).toHaveLength(0);
    env.clock.advanceBy(10 * 60_000);
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(jobDoc(env, uid, DATE).stage_attempts).toBe(1);
  }, 30_000);

  it('a schema rejection is still a stage failure (counted, retried in the same run)', async () => {
    const uid = await prepare();
    let calls = 0;
    env.lectureLlm.setGenerateJson((request) => {
      if (request.role === 'lecture_quiz') {
        calls += 1;
        if (calls <= 2) return { data: { nope: true }, cost_usd: 0 };
      }
      return defaultLectureGenerate(request);
    });
    expect((await runLectureJob(env.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(calls).toBe(3);
  }, 30_000);
});
