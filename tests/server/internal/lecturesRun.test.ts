import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { LECTURE_RUN_BUDGET_MS, LECTURE_SEGMENT_GAP_MS } from '../../../server/config/caps.js';
import { setValidated } from '../../../server/lib/firestore.js';
import { SystemStateSchema } from '../../../server/lib/schema/index.js';
import { segmentScript } from '../../../server/modules/lecture/tts.js';
import type { LectureJob } from '../../../shared/types/entities.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { defaultLectureGenerate, jobDoc, lectureDoc, postLecturesRun, seedMaterials, setKst } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
const STAGE_SEC = 100; // 대본 단계 하나가 걸리는 모의 시간(리스 150초 안)
let env: TestEnv;
afterEach(() => env.dispose());

/** 여러 사용자의 잡이 섞여도 각 조각이 속한 잡의 대본으로 길이를 365초에 맞춘다. */
function fitAll(e: TestEnv, uids: string[], totalSec = 365): void {
  e.tts.configure({
    ...e.tts.settings,
    durationFor: (call) => {
      for (const uid of uids) {
        const job = e.store.peek(`lecture_jobs/${uid}_${DATE}`) as unknown as LectureJob | undefined;
        if (!job || job.status !== 'generating' || job.stage !== 'tts') continue;
        const segments = segmentScript(job.script_text ?? '');
        if (!segments.some((segment) => segment.text === call.req.text)) continue;
        const chars = segments.reduce((sum, segment) => sum + Array.from(segment.text).length, 0);
        const speech = totalSec - ((segments.length - 1) * LECTURE_SEGMENT_GAP_MS) / 1000;
        return (Array.from(call.req.text).length / chars) * speech;
      }
      throw new Error('tts call does not belong to a generating job');
    },
  });
}

async function seedUsers(n: number): Promise<string[]> {
  const uids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const account = await env.seedAccount({ kind: 'real' });
    await seedMaterials(env, account.uid, 1, DATE);
    uids.push(account.uid);
  }
  return uids;
}

const systemMain = (): Record<string, unknown> | null => env.store.peek('system_state/main') as Record<string, unknown> | null;

describe('S4-2 acceptance 1: lectures/run time budget and {remaining, processed}', () => {
  it('stops inside the 240 s budget at a stage boundary, reports remaining, and later calls drain it', async () => {
    env = createTestEnv();
    setKst(env, DATE, '04:00');
    const uids = await seedUsers(4);
    fitAll(env, uids);
    // 대본 생성 한 번에 100초가 흐르게 한다(모의 시계).
    env.lectureLlm.setGenerateJson((req) => {
      if (req.role === 'lecture_script') env.clock.advanceBy(STAGE_SEC * 1000);
      return defaultLectureGenerate(req);
    });

    const startMs = env.clock.now().getTime();
    const first = await postLecturesRun(env);
    const elapsedMs = env.clock.now().getTime() - startMs;
    expect(first.status).toBe(200);
    expect(Object.keys(first.json).sort()).toEqual(['processed', 'remaining']);
    // 예산 240초를 넘긴 뒤에는 새 단계를 시작하지 않는다: 넘김은 진행 중이던 단계 하나(100초)까지다.
    expect(elapsedMs).toBeLessThanOrEqual(LECTURE_RUN_BUDGET_MS + STAGE_SEC * 1000);
    expect(first.json.remaining).toBeGreaterThan(0);
    expect(Number(first.json.processed) + Number(first.json.remaining)).toBe(4);

    // 폴러가 곧바로 다시 부르는 것과 같다. 상한(30회) 안에서 모두 끝난다.
    let calls = 1;
    let last = first;
    while (Number(last.json.remaining) > 0 && calls < 30) {
      last = await postLecturesRun(env);
      calls += 1;
    }
    expect(last).toEqual({ status: 200, json: { remaining: 0, processed: expect.any(Number) } });
    for (const uid of uids) {
      expect(jobDoc(env, uid, DATE).status).toBe('ready');
      expect(lectureDoc(env, uid, DATE)?.playable).toBe(true);
    }
    expect(calls).toBeLessThan(30);
  }, 60_000);

  it('with nothing to do answers {remaining:0, processed:0}', async () => {
    env = createTestEnv();
    setKst(env, DATE, '04:00');
    expect(await postLecturesRun(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
  });
});

describe('S4-2 §5.2: every /internal/jobs/* call updates last_internal_run_at; maintenance answers 503', () => {
  it('creates system_state/main on the first job call and moves last_internal_run_at on each later call', async () => {
    env = createTestEnv();
    const at1 = setKst(env, DATE, '04:00');
    expect(systemMain()).toBeNull();
    expect((await postLecturesRun(env)).status).toBe(200);
    expect(systemMain()).toMatchObject({ maintenance: false });
    expect((systemMain()?.last_internal_run_at as Timestamp).toMillis()).toBe(at1.getTime());

    const at2 = setKst(env, DATE, '04:10');
    const client = await env.anonymousRequest();
    try {
      for (const path of ['/internal/jobs/media/run', '/internal/jobs/reviews/run', '/internal/jobs/lectures/preflight']) {
        env.clock.advanceBy(1000);
        const response = await client.post(path, {}, { headers: { 'X-Internal-Secret': env.internalSecret } });
        expect(response.status, path).toBe(200);
        expect((systemMain()?.last_internal_run_at as Timestamp).toMillis(), path).toBe(env.clock.now().getTime());
      }
    } finally {
      await client.close();
    }
    expect((systemMain()?.last_internal_run_at as Timestamp).toMillis()).toBeGreaterThan(at2.getTime());
  });

  it('in maintenance mode the job answers 503 MAINTENANCE, creates no lecture job, and still records the poller heartbeat', async () => {
    env = createTestEnv();
    setKst(env, DATE, '03:00');
    await setValidated(env.store, SystemStateSchema, 'system_state/main', {
      last_internal_run_at: null,
      maintenance: true,
      updated_at: Timestamp.fromDate(env.clock.now()),
    });
    const [uid] = await seedUsers(1);
    const at = setKst(env, DATE, '04:00');
    const result = await postLecturesRun(env);
    expect(result.status).toBe(503);
    expect(result.json).toMatchObject({ error: 'MAINTENANCE' });
    expect(env.store.peek(`lecture_jobs/${uid}_${DATE}`)).toBeNull();
    expect(systemMain()).toMatchObject({ maintenance: true });
    expect((systemMain()?.last_internal_run_at as Timestamp).toMillis()).toBe(at.getTime());
  });
});
