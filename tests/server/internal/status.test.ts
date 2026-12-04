import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { kstAt } from '../../../server/lib/kstDate.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { seedCall } from '../../helpers/callFixtures.js';
import { seedJob } from '../../helpers/lectureFixtures.js';
import { makeDrive, seedUploadedLecture } from '../../helpers/mediaFixtures.js';
import type { InternalStatus } from '../../../shared/types/api.js';

const DATE = '2026-12-04';
const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function getStatus(env: TestEnv, query = `?date=${DATE}`, secret: string | null = env.internalSecret): Promise<{ status: number; json: unknown }> {
  const client = await env.anonymousRequest();
  open.push(client);
  const response = await client.get(`/internal/status${query}`, { headers: secret === null ? {} : { 'X-Internal-Secret': secret } });
  return { status: response.status, json: await response.json() };
}

async function postJob(env: TestEnv, path: string, body: unknown = {}): Promise<number> {
  const client = await env.anonymousRequest();
  open.push(client);
  return (await client.post(path, body, { headers: { 'X-Internal-Secret': env.internalSecret } })).status;
}

/** u1(real) ready·재생 가능, u2(real) generating, u3(test) pending, u4(test) failed. */
async function seedDay(env: TestEnv): Promise<void> {
  await seedUploadedLecture(env, 'u1', DATE, { kind: 'real' });
  await seedJob(env, 'u1', DATE, ['m1'], { status: 'ready', stage: 'done' });
  await env.seedAccount({ uid: 'u2', kind: 'real' });
  await seedJob(env, 'u2', DATE, ['m2'], { status: 'generating', stage: 'tts' });
  await env.seedAccount({ uid: 'u3', kind: 'test' });
  await seedJob(env, 'u3', DATE, ['m3']);
  await env.seedAccount({ uid: 'u4', kind: 'test' });
  await seedJob(env, 'u4', DATE, ['m4'], { status: 'failed', last_error: 'LECTURE_FAILED' });
}

describe('S4-2 acceptance 2: GET /internal/status writes nothing', () => {
  it('10 consecutive calls add no LectureJob document and no write at all', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '04:30'), drive: makeDrive() });
    await seedDay(env);
    env.clock.set(kstAt(DATE, '06:00'));
    const jobsBefore = env.store.count('lecture_jobs');
    const writesBefore = env.store.writes.length;
    const pathsBefore = env.store.paths().length;

    for (let i = 0; i < 10; i += 1) {
      const result = await getStatus(env);
      expect(result.status).toBe(200);
      env.clock.advanceBy(60_000);
    }
    expect(env.store.count('lecture_jobs') - jobsBefore).toBe(0);
    expect(env.store.writes.length - writesBefore).toBe(0);
    expect(env.store.paths().length).toBe(pathsBefore);
    const statusLogs = env
      .requestLogs()
      .map((entry) => entry as { path?: string; fs_reads?: number; fs_writes?: number })
      .filter((entry) => String(entry.path).startsWith('/internal/status'));
    expect(statusLogs).toHaveLength(10);
    for (const extra of statusLogs) {
      expect(extra.fs_writes).toBe(0);
      expect(extra.fs_reads).toBeGreaterThan(0);
    }
    // GET은 last_internal_run_at도 건드리지 않는다(폴러 생존 신호는 /internal/jobs/*만).
    expect(env.store.peek('system_state/main')).toBeNull();
  });
});

describe('S4-2 API-45 InternalStatus fields', () => {
  it('counts jobs by status, playable lectures, preflight results, deliveries and reviews; kind filters by account kind', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '04:30'), drive: makeDrive() });
    await seedDay(env);
    // 복기 대기 2건(ended·ended_interrupted), 고착 live 1건(하트비트 5분 전), 정상 live 1건.
    await seedCall(env, 'u2', { status: 'ended' });
    await seedCall(env, 'u3', { status: 'ended_interrupted' });
    env.clock.set(kstAt(DATE, '06:30'));
    await seedCall(env, 'u2', { status: 'live', last_heartbeat_at: Timestamp.fromMillis(env.clock.now().getTime() - 5 * 60_000) });
    await seedCall(env, 'u1', { status: 'live', last_heartbeat_at: Timestamp.fromDate(env.clock.now()) });
    expect(await postJob(env, '/internal/jobs/lectures/preflight')).toBe(200);

    const all = (await getStatus(env)).json as InternalStatus;
    expect(all).toEqual({
      date: DATE,
      maintenance: false,
      last_internal_run_at: kstAt(DATE, '06:30').toISOString(),
      lectures: { targets: 4, pending: 1, generating: 1, ready: 1, failed: 1, playable: 1 },
      preflight: { ok: 1, fail: 0 },
      deliveries: { delivered: 0, skipped_no_subscription: 0, not_delivered: 1, not_playable: 3 },
      reviews: { unreviewed: 2, stuck_live: 1 },
    });

    const real = (await getStatus(env, `?date=${DATE}&kind=real`)).json as InternalStatus;
    expect(real.lectures).toEqual({ targets: 2, pending: 0, generating: 1, ready: 1, failed: 0, playable: 1 });
    expect(real.deliveries).toEqual({ delivered: 0, skipped_no_subscription: 0, not_delivered: 1, not_playable: 1 });
    const test = (await getStatus(env, `?date=${DATE}&kind=test`)).json as InternalStatus;
    expect(test.lectures).toEqual({ targets: 2, pending: 1, generating: 0, ready: 0, failed: 1, playable: 0 });
    expect(test.preflight).toEqual({ ok: 0, fail: 0 });
  });

  it('defaults to today (KST) and an empty day is all zeros', async () => {
    const env = createTestEnv({ now: kstAt('2026-12-05', '00:00') });
    const result = (await getStatus(env, '')).json as InternalStatus;
    expect(result.date).toBe('2026-12-05');
    expect(result.lectures).toEqual({ targets: 0, pending: 0, generating: 0, ready: 0, failed: 0, playable: 0 });
    expect(result.last_internal_run_at).toBeNull();
  });

  it('is 404 without the right secret and 400 for a bad date, kind or extra parameter', async () => {
    const env = createTestEnv({ now: kstAt(DATE, '06:30') });
    expect((await getStatus(env, `?date=${DATE}`, null)).status).toBe(404);
    expect((await getStatus(env, `?date=${DATE}`, 'wrong')).status).toBe(404);
    expect((await getStatus(env, '?date=2026-02-30')).status).toBe(400);
    expect((await getStatus(env, `?date=${DATE}&kind=admin`)).status).toBe(400);
    expect((await getStatus(env, `?date=${DATE}&x=1`)).status).toBe(400);
    expect((await getStatus(env, `?date=${DATE}&date=${DATE}`)).status).toBe(400);
  });
});
