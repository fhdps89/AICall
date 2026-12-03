import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCurriculum } from '../../../server/domain/curricula.js';
import { CONSENT_VERSION } from '../../../server/config/consent.js';
import { MeteredDb, RequestMeter } from '../../../server/lib/firestore.js';
import { markSeenToday } from '../../../server/modules/account/seen.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { signUpReal } from '../../helpers/flows.js';

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function signedUp(env: TestEnv, curriculum: 'us_travel' | 'opic' = 'us_travel'): Promise<AuthedRequest> {
  const client = await signUpReal(env, 'u1', 'u1@example.test', curriculum);
  open.push(client);
  return client;
}

const lastRequestLog = (env: TestEnv): Record<string, unknown> => env.requestLogs().at(-1) as Record<string, unknown>;

describe('acceptance 6: GET /api/home (API-07)', () => {
  it('is one HTTP call with zero writes and returns the documented body', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    env.store.resetWrites();

    const response = await client.get('/api/home');
    expect(response.status).toBe(200);
    expect(env.store.writes).toHaveLength(0);
    const entry = lastRequestLog(env);
    expect(entry).toMatchObject({ method: 'GET', status: '200', fs_writes: 0 });
    // 계정(세션 검사) + Plan + Progress + 오늘 usage_daily(S2-2): 네 문서 읽기. 그 밖의 읽기가 없다.
    expect(entry.fs_reads).toBe(4);

    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['account', 'active_curriculum', 'consent_required', 'curriculum_done', 'lecture_today', 'lesson_title_en', 'next_lesson_index', 'usage_remaining_sec'].sort(),
    );
    expect(body).toMatchObject({
      active_curriculum: 'us_travel',
      next_lesson_index: 0,
      lesson_title_en: loadCurriculum('us_travel')[0]?.title_en,
      lecture_today: null,
      usage_remaining_sec: 600,
      consent_required: true,
      curriculum_done: false,
    });
  });

  it('does not leak uid, email or anything beyond the account summary', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    const body = (await (await client.get('/api/home')).json()) as { account: Record<string, unknown> };
    expect(Object.keys(body.account).sort()).toEqual(
      [
        'active_curriculum', 'active_curriculum_changed_at', 'created_at', 'kind', 'last_seen_date',
        'recording_consent_at', 'recording_consent_version', 'status', 'timezone',
      ].sort(),
    );
    expect(JSON.stringify(body)).not.toContain('u1@example.test');
    expect(JSON.stringify(body)).not.toContain('"uid"');
  });

  it('consent_required follows consent and withdrawal', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    const required = async (): Promise<boolean> => ((await (await client.get('/api/home')).json()) as { consent_required: boolean }).consent_required;
    expect(await required()).toBe(true);
    await client.post('/api/account/consent', { consent_version: CONSENT_VERSION });
    expect(await required()).toBe(false);
    await client.post('/api/account/consent/withdraw', {});
    expect(await required()).toBe(true);
  });

  it('the next lesson follows the pace: progress and lessons_per_call, and the active curriculum', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    await env.store.update('accounts/u1/progress/us_travel', { completed_calls: 3 });
    await env.store.update('accounts/u1/plan/us_travel', { lessons_per_call: 2 });
    const lessons = loadCurriculum('us_travel');
    const body = (await (await client.get('/api/home')).json()) as { next_lesson_index: number; lesson_title_en: string };
    expect(body.next_lesson_index).toBe(6);
    expect(body.lesson_title_en).toBe(lessons[6]?.title_en);

    await client.post('/api/account/curriculum', { curriculum: 'opic' });
    const opic = (await (await client.get('/api/home')).json()) as { active_curriculum: string; next_lesson_index: number; lesson_title_en: string };
    expect(opic.active_curriculum).toBe('opic');
    expect(opic.next_lesson_index).toBe(0);
    expect(opic.lesson_title_en).toBe(loadCurriculum('opic')[0]?.title_en);
  });

  it('reports curriculum_done with no title once every lesson is behind the user', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    const total = loadCurriculum('us_travel').length;
    await env.store.update('accounts/u1/progress/us_travel', { completed_calls: total });
    const body = (await (await client.get('/api/home')).json()) as { curriculum_done: boolean; lesson_title_en: string | null; next_lesson_index: number };
    expect(body).toMatchObject({ curriculum_done: true, lesson_title_en: null, next_lesson_index: total - 1 });
  });

  it('the write guard blocks any write on a GET (WriteOnGetError would make this 500)', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    const response = await client.get('/api/home');
    expect(response.status).toBe(200);
    expect(lastRequestLog(env).fs_writes).toBe(0);
  });
});

describe('acceptance 6: POST /api/home/seen (API-08)', () => {
  it('writes last_seen_date once on the first call of a KST day and not on the second', async () => {
    const env = createTestEnv({ now: '2026-12-03T00:00:00.000Z' });
    const client = await signedUp(env);
    expect((env.store.peek('accounts/u1') as { last_seen_date: string }).last_seen_date).toBe('2026-12-03');

    env.clock.advanceBy(24 * 3_600_000);
    env.store.resetWrites();
    const first = await client.post('/api/home/seen', { t_home_ready_ms: 1234 });
    expect(first.status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]).toMatchObject({ op: 'update', path: 'accounts/u1', data: { last_seen_date: '2026-12-04' } });
    expect(lastRequestLog(env)).toMatchObject({ fs_writes: 1, t_home_ready_ms: 1234 });

    const second = await client.post('/api/home/seen', { t_home_ready_ms: 987 });
    expect(second.status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    expect(lastRequestLog(env)).toMatchObject({ fs_writes: 0, t_home_ready_ms: 987 });
  });

  it('on the signup day itself the first call writes nothing (last_seen_date is already today)', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    env.store.resetWrites();
    expect((await client.post('/api/home/seen', { t_home_ready_ms: 10 })).status).toBe(204);
    expect(env.store.writes).toHaveLength(0);
  });

  it('flips exactly at KST midnight: 23:59:59 KST is still the same day, 00:00:00 KST writes', async () => {
    // 2026-12-03T14:59:59Z = 2026-12-03 23:59:59 KST
    const env = createTestEnv({ now: '2026-12-03T14:59:59.000Z' });
    const client = await signedUp(env);
    env.store.resetWrites();
    await client.post('/api/home/seen', { t_home_ready_ms: 1 });
    expect(env.store.writes).toHaveLength(0);

    env.clock.advanceBy(1000); // 2026-12-04 00:00:00 KST
    await client.post('/api/home/seen', { t_home_ready_ms: 2 });
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]?.data).toEqual({ last_seen_date: '2026-12-04' });
    await client.post('/api/home/seen', { t_home_ready_ms: 3 });
    expect(env.store.writes).toHaveLength(1);
  });

  it('rejects malformed t_home_ready_ms with 400 and writes nothing', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    env.clock.advanceBy(48 * 3_600_000);
    env.store.resetWrites();
    for (const body of [{}, { t_home_ready_ms: -1 }, { t_home_ready_ms: '12' }, { t_home_ready_ms: null }, { t_home_ready_ms: 1, extra: 1 }]) {
      expect((await client.post('/api/home/seen', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(env.store.writes).toHaveLength(0);
  });

  it('needs the CSRF header like every other state-changing route', async () => {
    const env = createTestEnv();
    await signUpReal(env, 'u1', 'u1@example.test').then((c) => c.close());
    const client = await env.authedRequest('u1', { email: 'u1@example.test', csrf: 'missing' });
    open.push(client);
    expect((await client.post('/api/home/seen', { t_home_ready_ms: 1 })).status).toBe(403);
  });

  it('a stale last_seen_date in the past is brought up to today in a single write', async () => {
    const env = createTestEnv();
    const client = await signedUp(env);
    await env.store.update('accounts/u1', { last_seen_date: '2026-11-20', active_curriculum_changed_at: Timestamp.fromDate(env.clock.now()) });
    env.store.resetWrites();
    await client.post('/api/home/seen', { t_home_ready_ms: 5 });
    expect(env.store.writes).toHaveLength(1);
    expect((env.store.peek('accounts/u1') as { last_seen_date: string }).last_seen_date).toBe('2026-12-03');
  });
});

describe('POST /api/home/seen concurrency (read + conditional write in one transaction)', () => {
  it('uses one transactional read and 0 or 1 write', async () => {
    const env = createTestEnv({ now: '2026-12-03T00:00:00.000Z' });
    await signedUp(env);
    env.clock.advanceBy(24 * 3_600_000);

    const meter = new RequestMeter('POST');
    const db = new MeteredDb(env.store, meter);
    expect(await markSeenToday(db, env.clock, 'u1')).toBe(true);
    expect(meter.logFields()).toMatchObject({ fs_reads: 1, fs_writes: 1 });

    const again = new RequestMeter('POST');
    expect(await markSeenToday(new MeteredDb(env.store, again), env.clock, 'u1')).toBe(false);
    expect(again.logFields()).toMatchObject({ fs_reads: 1, fs_writes: 0 });
  });

  it('two parallel first-of-day calls write exactly once (InMemoryDb retries the transaction whose read went stale)', async () => {
    const env = createTestEnv({ now: '2026-12-03T00:00:00.000Z' });
    await signedUp(env);
    env.clock.advanceBy(24 * 3_600_000);
    env.store.resetWrites();

    const results = await Promise.all([markSeenToday(env.store, env.clock, 'u1'), markSeenToday(env.store, env.clock, 'u1'), markSeenToday(env.store, env.clock, 'u1')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]).toMatchObject({ op: 'update', path: 'accounts/u1', data: { last_seen_date: '2026-12-04' } });
  });

  it('two parallel HTTP calls (two tabs) also leave a single write', async () => {
    const env = createTestEnv({ now: '2026-12-03T00:00:00.000Z' });
    const client = await signedUp(env);
    env.clock.advanceBy(24 * 3_600_000);
    env.store.resetWrites();
    const responses = await Promise.all([
      client.post('/api/home/seen', { t_home_ready_ms: 1 }),
      client.post('/api/home/seen', { t_home_ready_ms: 2 }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([204, 204]);
    expect(env.store.writes).toHaveLength(1);
  });
});
