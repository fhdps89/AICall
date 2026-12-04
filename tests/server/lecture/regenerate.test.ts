import { afterEach, describe, expect, it } from 'vitest';
import { createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { startRegeneration } from '../../../server/modules/lecture/regenerate.js';
import { runLectureJob } from '../../../server/modules/lecture/runner.js';
import { createTestEnv, type TestEnv, type TestEnvOptions } from '../../helpers/createTestEnv.js';
import {
  defaultLectureGenerate,
  fitTtsLength,
  jobDoc,
  lectureDoc,
  postLecturesRun,
  postRegenerate,
  seedMaterials,
  seedUsage,
  setKst,
  usageDoc,
} from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
let env: TestEnv | null = null;
afterEach(() => {
  env?.dispose();
  env = null;
});

async function readyLecture(options: TestEnvOptions = {}, kind: 'real' | 'test' = 'real') {
  const e = createTestEnv(options);
  env = e;
  setKst(e, DATE, '04:05');
  const account = await e.seedAccount({ kind });
  const mistakes = await seedMaterials(e, account.uid, 2, DATE);
  await createJobForUser(e.lectureDeps(), account.uid, DATE);
  fitTtsLength(e, account.uid, DATE, 365);
  expect((await runLectureJob(e.lectureDeps(), account.uid, DATE)).outcome).toBe('ready');
  setKst(e, DATE, '08:00');
  return { e, uid: account.uid, mistakes };
}

const mistakeDoc = (e: TestEnv, uid: string, id: string) => e.store.peek(`accounts/${uid}/mistakes/${id}`) as Record<string, unknown>;

describe('S4-1 manual regeneration (acceptance 5, API-24)', () => {
  it('ready → generating(manual_regen, attempt 2) → ready v2 with the same materials; mistakes untouched; old mp3 deleted', async () => {
    const { e, uid, mistakes } = await readyLecture();
    const v1 = lectureDoc(e, uid, DATE) as Record<string, unknown>;
    const mistakesBefore = mistakes.map((m) => mistakeDoc(e, uid, m.mistake_id));
    const scriptCallsBefore = e.lectureLlm.generateJsonCalls.filter((c) => c.role === 'lecture_script').length;

    const response = await postRegenerate(e, uid, DATE);
    expect(response).toEqual({ status: 200, json: { status: 'ready' } });

    const job = jobDoc(e, uid, DATE);
    expect(job).toMatchObject({ status: 'ready', trigger: 'manual_regen', attempt_no: 2, mistake_ids: mistakes.map((m) => m.mistake_id) });
    const v2 = lectureDoc(e, uid, DATE) as Record<string, unknown>;
    expect(v2).toMatchObject({ version_no: 2, playable: true, mistake_ids: v1.mistake_ids, drive_path: `원콜V2/lectures/${uid}/${DATE}_v2.mp3` });
    expect(v2.drive_file_id).not.toBe(v1.drive_file_id);
    expect(e.drive.hasFile(String(v1.drive_file_id))).toBe(false);
    expect(e.drive.getStoredFileCount()).toBe(1);
    expect(mistakes.map((m) => mistakeDoc(e, uid, m.mistake_id))).toEqual(mistakesBefore);
    expect(e.lectureLlm.generateJsonCalls.filter((c) => c.role === 'lecture_script').length).toBe(scriptCallsBefore + 1);
    expect(String(v2.script_text).split('\n')[1]).toMatch(/^Coach: 지난 통화에서 틀린 표현/);
    expect(usageDoc(e, uid, DATE)).toMatchObject({ lecture_success: 2, tts_sec_success: 730 });
  }, 30_000);

  it('the old version stays playable while the new one is being generated', async () => {
    const { e, uid } = await readyLecture();
    const v1 = lectureDoc(e, uid, DATE) as Record<string, unknown>;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstCall = e.tts.calls.length;
    e.tts.configure({ ...e.tts.settings, beforeReturn: (call) => (call.index === firstCall + 1 ? gate : undefined) });
    await startRegeneration(e.lectureDeps(), uid, DATE, 'real');
    const running = runLectureJob(e.lectureDeps(), uid, DATE);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'generating', stage: 'tts' });
    expect(lectureDoc(e, uid, DATE)).toMatchObject({ playable: true, version_no: 1, drive_file_id: v1.drive_file_id });
    expect(e.drive.hasFile(String(v1.drive_file_id))).toBe(true);
    release();
    expect((await running).outcome).toBe('ready');
    expect(e.drive.hasFile(String(v1.drive_file_id))).toBe(false);
  }, 30_000);

  it('answers 202 {status:generating} when the sync budget runs out; the next lectures/run finishes it', async () => {
    const { e, uid } = await readyLecture({ lecture: { regenSyncBudgetMs: 0 } });
    expect(await postRegenerate(e, uid, DATE)).toEqual({ status: 202, json: { status: 'generating' } });
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'generating', trigger: 'manual_regen', lease_until: null });
    expect(lectureDoc(e, uid, DATE)).toMatchObject({ version_no: 1, playable: true });
    expect((await postLecturesRun(e)).json).toEqual({ remaining: 0, processed: 1 });
    expect(lectureDoc(e, uid, DATE)).toMatchObject({ version_no: 2 });
  }, 30_000);

  it('a sync run that ends failed answers 503 INTERNAL with the standard error body (never status:failed)', async () => {
    const { e, uid } = await readyLecture();
    e.lectureLlm.setGenerateJson(() => {
      throw new Error('model down');
    });
    const response = await postRegenerate(e, uid, DATE);
    expect(response.status).toBe(503);
    expect(response.json).toEqual({ error: 'INTERNAL', message_ko: expect.any(String) });
    expect(response.json).not.toHaveProperty('status');
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'failed', trigger: 'manual_regen' });
    // 옛 본은 그대로 재생된다.
    expect(lectureDoc(e, uid, DATE)).toMatchObject({ version_no: 1, playable: true });
  }, 30_000);

  it('a sync run that cools down (LLM 429) answers 202 {status:generating}', async () => {
    const { e, uid } = await readyLecture();
    e.lectureLlm.setGenerateJson((req) => {
      if (req.role === 'lecture_script') throw Object.assign(new Error('quota'), { status: 429 });
      return defaultLectureGenerate(req);
    });
    expect(await postRegenerate(e, uid, DATE)).toEqual({ status: 202, json: { status: 'generating' } });
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'generating', stage_attempts: 0, last_error: 'RATE_LIMITED' });
  }, 30_000);

  it('rejects a date that is not today with 409 NOT_TODAY (edge)', async () => {
    const { e, uid } = await readyLecture();
    const response = await postRegenerate(e, uid, '2026-12-03');
    expect(response.status).toBe(409);
    expect(response.json.error).toBe('NOT_TODAY');
    expect(jobDoc(e, uid, DATE).trigger).toBe('auto');
  }, 30_000);

  it('rejects while generating (409 NOT_READY), a missing confirm (400) and an unknown day (404)', async () => {
    const { e, uid } = await readyLecture({ lecture: { regenSyncBudgetMs: 0 } });
    expect((await postRegenerate(e, uid, DATE, {})).status).toBe(400);
    expect((await postRegenerate(e, uid, DATE)).status).toBe(202);
    const again = await postRegenerate(e, uid, DATE);
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('NOT_READY');
    const other = await e.seedAccount({ kind: 'real' });
    expect((await postRegenerate(e, other.uid, DATE)).status).toBe(404);
  }, 30_000);

  it('blocks extra synthesis when the 1,200 s success cap would be passed (429 CAP_TTS), boundary 830/831', async () => {
    const { e, uid } = await readyLecture();
    // 자동 강의 365초가 이미 있다. 365 + 465 = 830 → 830 + 370 = 1200(허용), 831이면 차단.
    const path = `usage_daily/${uid}_${DATE}`;
    const set = (sec: number) => e.store.update(path, { tts_sec_success: sec });
    await set(831);
    const blocked = await postRegenerate(e, uid, DATE);
    expect(blocked.status).toBe(429);
    expect(blocked.json.error).toBe('CAP_TTS');
    const ttsCalls = e.tts.calls.length;
    await set(830);
    expect((await postRegenerate(e, uid, DATE)).status).toBe(200);
    expect(e.tts.calls.length).toBeGreaterThan(ttsCalls);
  }, 30_000);

  it('blocks a third successful lecture for real accounts (429 CAP_LECTURE)', async () => {
    const { e, uid } = await readyLecture();
    expect((await postRegenerate(e, uid, DATE)).status).toBe(200);
    const third = await postRegenerate(e, uid, DATE);
    expect(third.status).toBe(429);
    expect(third.json.error).toBe('CAP_LECTURE');
  }, 60_000);

  it('blocks when the failed-synthesis cap is reached (429 CAP_TTS)', async () => {
    const { e, uid } = await readyLecture();
    await e.store.update(`usage_daily/${uid}_${DATE}`, { tts_sec_failed: 600 });
    const response = await postRegenerate(e, uid, DATE);
    expect(response.status).toBe(429);
    expect(response.json.error).toBe('CAP_TTS');
  }, 30_000);

  it('test accounts use 5 lectures / 3,000 s', async () => {
    const e = createTestEnv();
    env = e;
    setKst(e, DATE, '08:00');
    const account = await e.seedAccount({ kind: 'test' });
    await seedUsage(e, account.uid, DATE, 'test', { lecture_success: 4, tts_sec_success: 2630 });
    const mistakes = await seedMaterials(e, account.uid, 1, DATE);
    const { seedJob } = await import('../../helpers/lectureFixtures.js');
    await seedJob(e, account.uid, DATE, [mistakes[0]!.mistake_id], { status: 'ready', stage: 'done' });
    await expect(startRegeneration(e.lectureDeps(), account.uid, DATE, 'test')).resolves.toMatchObject({ status: 'generating', attempt_no: 2 });
  });

  it('manual retry from failed resumes the failed stage and the first ready commit moves mistakes to due_call (edge)', async () => {
    const e = createTestEnv();
    env = e;
    setKst(e, DATE, '04:05');
    const account = await e.seedAccount({ kind: 'real' });
    const mistakes = await seedMaterials(e, account.uid, 2, DATE);
    await createJobForUser(e.lectureDeps(), account.uid, DATE);
    fitTtsLength(e, account.uid, DATE, 365);
    e.lectureLlm.setGenerateJson((req) => {
      if (req.role === 'lecture_quiz') throw new Error('quiz down');
      return defaultLectureGenerate(req);
    });
    expect((await runLectureJob(e.lectureDeps(), account.uid, DATE)).outcome).toBe('failed');
    e.lectureLlm.setGenerateJson(defaultLectureGenerate);
    const scriptCalls = e.lectureLlm.generateJsonCalls.filter((c) => c.role === 'lecture_script').length;
    expect(await postRegenerate(e, account.uid, DATE)).toEqual({ status: 200, json: { status: 'ready' } });
    expect(e.lectureLlm.generateJsonCalls.filter((c) => c.role === 'lecture_script').length).toBe(scriptCalls);
    expect(jobDoc(e, account.uid, DATE)).toMatchObject({ status: 'ready', trigger: 'manual_regen', attempt_no: 2 });
    for (const m of mistakes) expect(mistakeDoc(e, account.uid, m.mistake_id)).toMatchObject({ status: 'due_call', last_lecture_date: DATE });
    expect(lectureDoc(e, account.uid, DATE)).toMatchObject({ version_no: 1 });
  }, 30_000);
});
