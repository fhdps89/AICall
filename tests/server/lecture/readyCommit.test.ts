import { afterEach, describe, expect, it } from 'vitest';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import type { DbTransaction } from '../../../server/lib/firestore.js';
import { createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { runLectureJob } from '../../../server/modules/lecture/runner.js';
import { createTestEnv, type TestEnv, type TestEnvOptions } from '../../helpers/createTestEnv.js';
import { fitTtsLength, jobDoc, lectureDoc, recordTransactions, seedMaterials, setKst, usageDoc } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
let env: TestEnv | null = null;
afterEach(() => {
  env?.dispose();
  env = null;
});

async function prepare(options: TestEnvOptions = {}, materials = 2) {
  const e = createTestEnv(options);
  env = e;
  setKst(e, DATE, '04:05');
  const account = await e.seedAccount({ kind: 'real' });
  const mistakes = await seedMaterials(e, account.uid, materials, DATE);
  await createJobForUser(e.lectureDeps(), account.uid, DATE);
  fitTtsLength(e, account.uid, DATE, 365);
  return { e, uid: account.uid, mistakes };
}

const mistakeDoc = (e: TestEnv, uid: string, id: string) => e.store.peek(`accounts/${uid}/mistakes/${id}`) as Record<string, unknown>;

describe('S4-1 ready commit (acceptance 4)', () => {
  it('writes lecture, media fields, mistakes, usage and the job in one transaction', async () => {
    const { e, uid, mistakes } = await prepare();
    const batches = recordTransactions(e);
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    const commit = batches.filter((batch) => batch.some((p) => p === `accounts/${uid}/lectures/${DATE}`));
    expect(commit).toHaveLength(1);
    expect(commit[0]?.sort()).toEqual(
      [
        `accounts/${uid}/lectures/${DATE}`,
        ...mistakes.map((m) => `accounts/${uid}/mistakes/${m.mistake_id}`),
        `usage_daily/${uid}_${DATE}`,
        `lecture_jobs/${uid}_${DATE}`,
      ].sort(),
    );
    const lecture = lectureDoc(e, uid, DATE) as Record<string, unknown>;
    expect(lecture).toMatchObject({ playable: true, version_no: 1, mistake_ids: mistakes.map((m) => m.mistake_id) });
    expect(lecture.drive_verified_at).not.toBeNull();
    expect(lecture.expires_at).not.toBeNull();
    for (const mistake of mistakes) {
      expect(mistakeDoc(e, uid, mistake.mistake_id)).toMatchObject({ status: 'due_call', last_lecture_date: DATE });
      // LectureModule은 status·last_lecture_date만 쓴다(recent_events·updated_at은 ReviewModule 소유).
      expect(mistakeDoc(e, uid, mistake.mistake_id).updated_at).toEqual(mistake.updated_at);
    }
    expect(usageDoc(e, uid, DATE)).toMatchObject({ lecture_success: 1, tts_sec_success: 365, tts_sec_failed: 0 });
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'ready', stage: 'done', lease_until: null, next_retry_at: null });
  }, 30_000);

  it('a crash inside the commit leaves nothing half-written and removes the just-uploaded file', async () => {
    const { e, uid, mistakes } = await prepare();
    const original = e.store.runTransaction.bind(e.store);
    let crash = true;
    e.store.runTransaction = (fn) =>
      original(async (tx) => {
        let touchesLecture = false;
        const wrapped: DbTransaction = {
          ...tx,
          get: (p) => tx.get(p),
          countWhere: (c, f, v) => tx.countWhere(c, f, v),
          create: (p, d) => {
            if (p.includes('/lectures/')) touchesLecture = true;
            tx.create(p, d);
          },
          set: (p, d) => tx.set(p, d),
          update: (p, d) => tx.update(p, d),
        };
        const result = await fn(wrapped);
        if (touchesLecture && crash) {
          crash = false;
          throw new Error('commit crashed');
        }
        return result;
      });
    await expect(runLectureJob(e.lectureDeps(), uid, DATE)).rejects.toThrow('commit crashed');
    expect(lectureDoc(e, uid, DATE)).toBeNull();
    for (const mistake of mistakes) expect(mistakeDoc(e, uid, mistake.mistake_id).status).toBe('due_lecture');
    expect(usageDoc(e, uid, DATE)?.lecture_success ?? 0).toBe(0);
    expect(e.drive.getStoredFileCount()).toBe(0);
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'generating', last_error: 'INTERNAL', lease_until: null });
    e.clock.advanceBy(10 * 60_000);
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    expect(e.drive.getStoredFileCount()).toBe(1);
  }, 30_000);

  it('a quiz failure stops before TTS and upload: no file on Drive', async () => {
    const { e, uid } = await prepare();
    const scripted = e.lectureLlm;
    const base = (await import('../../helpers/lectureFixtures.js')).defaultLectureGenerate;
    scripted.setGenerateJson((req) => {
      if (req.role === 'lecture_quiz') throw new Error('quiz down');
      return base(req);
    });
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('failed');
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'failed', stage: 'quiz', last_error: 'QUIZ_FAILED' });
    expect(e.tts.calls).toHaveLength(0);
    expect(e.drive.calls.filter((call) => call.method === 'uploadResumable')).toHaveLength(0);
    expect(e.drive.getStoredFileCount()).toBe(0);
    expect(jobDoc(e, uid, DATE).script_text).not.toBeNull();
  });

  it('a verify failure deletes the uploaded file right away and retries later', async () => {
    const { e, uid } = await prepare({ drive: new MockDriveStore({ scenario: 'size_mismatch' }) });
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('retry_later');
    expect(e.drive.calls.filter((call) => call.method === 'uploadResumable')).toHaveLength(1);
    expect(e.drive.getStoredFileCount()).toBe(0);
    expect(lectureDoc(e, uid, DATE)).toBeNull();
    expect(jobDoc(e, uid, DATE)).toMatchObject({ status: 'generating', upload_attempts: 1 });
    expect(String(jobDoc(e, uid, DATE).last_error)).toMatch(/^UPLOAD_/);
  }, 30_000);

  it('one material: dialogue and repeat-after-me come in two sets (edge)', async () => {
    const { e, uid } = await prepare({}, 1);
    expect((await runLectureJob(e.lectureDeps(), uid, DATE)).outcome).toBe('ready');
    const script = String(lectureDoc(e, uid, DATE)?.script_text);
    expect(script.match(/대화로/g)).toHaveLength(2);
    expect(script.match(/따라 말해/g)).toHaveLength(2);
    expect(script.split('\n')[1]).toMatch(/^Coach: 지난 통화에서 틀린 표현/);
    expect(script).not.toContain('어제 통화');
  }, 30_000);
});
