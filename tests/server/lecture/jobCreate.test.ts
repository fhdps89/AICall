import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { kstAt } from '../../../server/lib/kstDate.js';
import { createDailyJobs, createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { selectMaterials } from '../../../server/modules/lecture/select.js';
import type { Mistake } from '../../../shared/types/entities.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { fitTtsLength, jobDoc, lectureDoc, postLecturesRun, seedMaterials, seedMistake, setKst, usageDoc } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
const NEXT = '2026-12-05';
const night = (hhmm: string, date = DATE): Date => kstAt(date, hhmm);

let env: TestEnv;
beforeEach(() => {
  env = createTestEnv();
  setKst(env, DATE, '04:05');
});
afterEach(() => env.dispose());

describe('S4-1 job creation (acceptance 1)', () => {
  it('creates no job when the only open mistakes came from interrupted calls', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    await seedMistake(env, account.uid, { origin: 'interrupted', createdAt: night('01:00') });
    expect(await createJobForUser(env.lectureDeps(), account.uid, DATE)).toBe('no_material');
    expect(env.store.peek(`lecture_jobs/${account.uid}_${DATE}`)).toBeNull();
  });

  it('includes due_lecture retrieval failures and recurrences, ordered recurrence > retrieval_fail > new', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    const fresh = await seedMistake(env, account.uid, { createdAt: night('00:10') });
    const retrieval = await seedMistake(env, account.uid, {
      createdAt: night('00:20', '2026-12-01'),
      events: [
        { trigger: 'review_new', from: null, to: 'due_lecture', at: night('00:20', '2026-12-01') },
        { trigger: 'retrieval_fail', from: 'due_call', to: 'due_lecture', at: night('01:00') },
      ],
    });
    const recurrence = await seedMistake(env, account.uid, {
      createdAt: night('00:30', '2026-11-20'),
      repeat_count: 1,
      events: [
        { trigger: 'review_new', from: null, to: 'due_lecture', at: night('00:30', '2026-11-20') },
        { trigger: 'review_repeat', from: 'graduated', to: 'due_lecture', at: night('02:00') },
      ],
    });
    expect(await createJobForUser(env.lectureDeps(), account.uid, DATE)).toBe('created');
    expect(jobDoc(env, account.uid, DATE).mistake_ids).toEqual([recurrence.mistake_id, retrieval.mistake_id, fresh.mistake_id]);
    expect(jobDoc(env, account.uid, DATE)).toMatchObject({ status: 'pending', trigger: 'auto', attempt_no: 1, stage: 'script', lease_epoch: 0 });
  });

  it('uses the 04:00 snapshot: reviewed at 03:59 and 04:00 is in, 04:01 waits for the next day', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    const at0359 = await seedMistake(env, account.uid, { createdAt: night('03:59') });
    const at0400 = await seedMistake(env, account.uid, { createdAt: night('04:00') });
    const at0401 = await seedMistake(env, account.uid, { createdAt: night('04:01') });
    setKst(env, DATE, '04:30');
    expect(await createJobForUser(env.lectureDeps(), account.uid, DATE)).toBe('created');
    expect(jobDoc(env, account.uid, DATE).mistake_ids).toEqual([at0359.mistake_id, at0400.mistake_id]);
    // 다음 날 04:00 실행에는 들어간다(아직 due_lecture라면).
    setKst(env, NEXT, '04:00');
    expect(await createJobForUser(env.lectureDeps(), account.uid, NEXT)).toBe('created');
    expect(jobDoc(env, account.uid, NEXT).mistake_ids).toContain(at0401.mistake_id);
  });

  it('does nothing before 04:00 KST and creates at 04:00 exactly', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    await seedMistake(env, account.uid, { createdAt: night('01:00') });
    setKst(env, DATE, '03:59');
    expect(await createDailyJobs(env.lectureDeps())).toMatchObject({ window_open: false, created: 0 });
    setKst(env, DATE, '03:59', 59);
    expect((await createDailyJobs(env.lectureDeps())).created).toBe(0);
    setKst(env, DATE, '04:00');
    expect(await createDailyJobs(env.lectureDeps())).toMatchObject({ window_open: true, created: 1 });
    setKst(env, DATE, '04:01');
    expect(await createDailyJobs(env.lectureDeps())).toMatchObject({ created: 0, existing: 1 });
  });

  it('takes at most 4 materials when 5 or more are open (edge)', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    const seeded = await seedMaterials(env, account.uid, 6, DATE);
    expect(await createJobForUser(env.lectureDeps(), account.uid, DATE)).toBe('created');
    expect(jobDoc(env, account.uid, DATE).mistake_ids).toEqual(seeded.slice(0, 4).map((mistake) => mistake.mistake_id));
  });

  it('skips disabled accounts and accounts with nothing open', async () => {
    const active = await env.seedAccount({ kind: 'real' });
    const disabled = await env.seedAccount({ kind: 'real', status: 'disabled' });
    await env.seedAccount({ kind: 'test' });
    await seedMaterials(env, active.uid, 1, DATE);
    await seedMaterials(env, disabled.uid, 1, DATE);
    expect(await createDailyJobs(env.lectureDeps())).toMatchObject({ created: 1, no_material: 1 });
  });

  it('pure selection ignores dismissed, due_call and graduated mistakes', () => {
    const base = { origin: 'normal_call', recent_events: [], repeat_count: 0, last_recurred_at: null, last_tested_at: null } as unknown as Mistake;
    const ts = { toMillis: () => 0 };
    const make = (id: string, status: Mistake['status']): Mistake => ({ ...base, mistake_id: id, status, created_at: ts } as unknown as Mistake);
    const picked = selectMaterials([make('a', 'due_call'), make('b', 'due_lecture'), make('c', 'graduated'), make('d', 'dismissed')], 1);
    expect(picked.map((mistake) => mistake.mistake_id)).toEqual(['b']);
  });

  it('same-day automatic run twice is idempotent: one job, one lecture, one success (edge)', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    await seedMaterials(env, account.uid, 2, DATE);
    fitTtsLength(env, account.uid, DATE, 365);
    const first = await postLecturesRun(env);
    expect(first).toEqual({ status: 200, json: { remaining: 0, processed: 1 } });
    const ttsCalls = env.tts.calls.length;
    setKst(env, DATE, '04:15');
    const second = await postLecturesRun(env);
    expect(second).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
    expect(env.tts.calls.length).toBe(ttsCalls);
    expect(lectureDoc(env, account.uid, DATE)).toMatchObject({ version_no: 1, playable: true });
    expect(usageDoc(env, account.uid, DATE)).toMatchObject({ lecture_success: 1 });
    expect(env.store.paths().filter((p) => p.startsWith('lecture_jobs/'))).toHaveLength(1);
    expect(env.drive.getStoredFileCount()).toBe(1);
  }, 30_000);

  it('a GET never starts generation (forbidden)', async () => {
    const account = await env.seedAccount({ kind: 'real' });
    await seedMaterials(env, account.uid, 1, DATE);
    const client = await env.authedRequest(account.uid);
    try {
      expect((await client.get(`/api/lectures/${DATE}/regenerate`)).status).toBe(404);
    } finally {
      await client.close();
    }
    expect(env.store.paths().filter((p) => p.startsWith('lecture_jobs/'))).toHaveLength(0);
    expect(env.tts.calls).toHaveLength(0);
  });
});
