import { afterEach, describe, expect, it } from 'vitest';
import { TTS_SAMPLE_RATE_HZ } from '../../../server/adapters/tts.js';
import { buildLectureAudio, decideLength, timelineDurationSec } from '../../../server/modules/lecture/lengthFit.js';
import { createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { runLectureJob } from '../../../server/modules/lecture/runner.js';
import type { SynthesizedSegment } from '../../../server/modules/lecture/tts.js';
import { probeMp3 } from '../../helpers/audioFixtures.js';
import { createTestEnv, type TestEnv, type TestEnvOptions } from '../../helpers/createTestEnv.js';
import { fitTtsLength, jobDoc, lectureDoc, opsAlertDocs, promptInput, seedMaterials, setKst, usageDoc } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
let env: TestEnv | null = null;
afterEach(() => {
  env?.dispose();
  env = null;
});

function segment(sec: number): SynthesizedSegment {
  const pcm = new Int16Array(Math.round(sec * TTS_SAMPLE_RATE_HZ));
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.round(3000 * Math.sin((2 * Math.PI * 200 * i) / TTS_SAMPLE_RATE_HZ));
  return { pcm, durationSec: pcm.length / TTS_SAMPLE_RATE_HZ };
}

async function prepare(options: TestEnvOptions = {}): Promise<{ env: TestEnv; uid: string }> {
  const created = createTestEnv(options);
  env = created;
  setKst(created, DATE, '04:05');
  const account = await created.seedAccount({ kind: 'real' });
  await seedMaterials(created, account.uid, 2, DATE);
  await createJobForUser(created.lectureDeps(), account.uid, DATE);
  return { env: created, uid: account.uid };
}

describe('S4-1 length fit decision (acceptance 3 boundaries)', () => {
  it.each([
    [351, { kind: 'resynth' }],
    [352, { kind: 'pad', padSec: 8 }],
    [359, { kind: 'pad', padSec: 1 }],
    [360, { kind: 'accept', padSec: 0 }],
    [370, { kind: 'accept', padSec: 0 }],
    [371, { kind: 'resynth' }],
    [Number.NaN, { kind: 'resynth' }],
  ])('%s seconds → %o', (sec, expected) => {
    expect(decideLength(sec)).toEqual(expected);
  });

  it('timeline length adds 300ms between segments only', () => {
    expect(timelineDurationSec([10, 20, 30])).toBeCloseTo(60.6, 6);
    expect(timelineDurationSec([])).toBe(0);
  });
});

describe('S4-1 lecture audio: 24k PCM → 44.1kHz mono 192k CBR mp3 (ffprobe)', () => {
  it('pads ≤8 s of silence after the closing and ffprobe reports 44100 Hz, 1 channel, 192 kbps', async () => {
    const parts = [segment(100), segment(100), segment(151.4)]; // 351.4 + 0.6 무음 = 352초 → 8초 패딩
    const total = timelineDurationSec(parts.map((part) => part.durationSec));
    const decision = decideLength(total);
    expect(decision.kind).toBe('pad');
    const audio = await buildLectureAudio(parts, decision.kind === 'pad' ? decision.padSec : 0);
    expect(audio.durationSec).toBeCloseTo(360, 2);
    const probe = probeMp3(audio.mp3);
    expect(probe).toMatchObject({ codec: 'mp3', sampleRate: 44_100, channels: 1, bitRate: 192_000 });
    expect(Math.abs(probe.durationSec - 360)).toBeLessThan(0.2);
  }, 30_000);
});

describe('S4-1 runner length handling (acceptance 3)', () => {
  it('>370 s: script-only length correction plus one re-synthesis, counted in stage_attempts', async () => {
    const { env: e, uid } = await prepare();
    fitTtsLength(e, uid, DATE, (job) => (job.stage_attempts === 1 ? 380 : 365));
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    const scripts = e.lectureLlm.generateJsonCalls.filter((call) => call.role === 'lecture_script');
    expect(scripts).toHaveLength(2);
    expect(promptInput(scripts[1]?.prompt as string).length_correction).toMatchObject({ direction: 'shorter', target_sec: 365 });
    // 퀴즈는 다시 만들지 않는다(대본만 보정).
    expect(e.lectureLlm.generateJsonCalls.filter((call) => call.role === 'lecture_quiz')).toHaveLength(1);
    expect(jobDoc(e, uid, DATE).stage_attempts).toBe(2);
    // 폐기 초는 합성 초(조각 사이 무음 제외)라 380초보다 조금 적다.
    const failed = Number(usageDoc(e, uid, DATE)?.tts_sec_failed);
    expect(failed).toBeGreaterThan(370);
    expect(failed).toBeLessThanOrEqual(380);
    expect(Number(usageDoc(e, uid, DATE)?.tts_sec_success)).toBeCloseTo(365, 0);
    expect(lectureDoc(e, uid, DATE)?.script_text).toBe(jobDoc(e, uid, DATE).script_text);
  }, 30_000);

  it('<352 s: lengthen and re-synthesize once; still outside → no ready commit (the discarded seconds then hit the 600 s cap)', async () => {
    const { env: e, uid } = await prepare();
    fitTtsLength(e, uid, DATE, 340);
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    const scripts = e.lectureLlm.generateJsonCalls.filter((call) => call.role === 'lecture_script');
    expect(promptInput(scripts[1]?.prompt as string).length_correction).toMatchObject({ direction: 'longer' });
    expect(scripts).toHaveLength(2);
    expect(e.tts.calls.length % 2).toBe(0);
    // 340초 두 번(조각 합 ≈ 677초)이 폐기돼 실패 합성 초 상한 600초에 걸린다. 세 번째 합성은 없다.
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'failed', stage_attempts: 2, last_error: 'TTS_FAILED_CAP' });
    expect(lectureDoc(e, uid, DATE)).toBeNull();
    expect(e.drive.getStoredFileCount()).toBe(0);
    expect(opsAlertDocs(e, 'LECTURE_FAILED')).toHaveLength(1);
  }, 30_000);

  it('352..360 s: pads to 360 and commits without a re-synthesis', async () => {
    const { env: e, uid } = await prepare();
    fitTtsLength(e, uid, DATE, 355);
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(Number(lectureDoc(e, uid, DATE)?.audio_duration_sec)).toBeCloseTo(360, 2);
    expect(e.lectureLlm.generateJsonCalls.filter((call) => call.role === 'lecture_script')).toHaveLength(1);
    expect(jobDoc(e, uid, DATE).stage_attempts).toBe(1);
  }, 30_000);

  it('an mp3 over the size cap is not uploaded and ends in failed(AUDIO_TOO_LARGE)', async () => {
    const { env: e, uid } = await prepare({ lecture: { maxAudioBytes: 1_000_000 } });
    fitTtsLength(e, uid, DATE, 365);
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'failed', last_error: 'AUDIO_TOO_LARGE' });
    expect(e.drive.calls.filter((call) => call.method === 'uploadResumable')).toHaveLength(0);
    expect(lectureDoc(e, uid, DATE)).toBeNull();
    expect(opsAlertDocs(e, 'LECTURE_FAILED')).toHaveLength(1);
  }, 30_000);

  it('uploads only audio/mpeg .mp3 (no m4a/wav output)', async () => {
    const { env: e, uid } = await prepare();
    fitTtsLength(e, uid, DATE, 365);
    await runLectureJob(e.lectureDeps(), uid, DATE);
    const uploads = e.drive.calls.filter((call) => call.method === 'uploadResumable');
    expect(uploads).toHaveLength(1);
    const meta = uploads[0]?.args[1] as { name: string; mime: string };
    expect(meta.mime).toBe('audio/mpeg');
    expect(meta.name).toBe(`${DATE}_v1.mp3`);
    expect(lectureDoc(e, uid, DATE)).toMatchObject({ audio_mime: 'audio/mpeg', audio_bitrate_kbps: 192, audio_sample_rate_hz: 44100 });
  }, 30_000);
});
