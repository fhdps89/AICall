import { afterEach, describe, expect, it } from 'vitest';
import { CONSENT_VERSION } from '../../../server/config/consent.js';
import { REAL_ACCOUNT_LIMIT } from '../../../server/config/caps.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { seedInvite, signUpReal } from '../../helpers/flows.js';

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function authed(env: TestEnv, uid: string, email?: string): Promise<AuthedRequest> {
  const client = await env.authedRequest(uid, email ? { email } : {});
  open.push(client);
  return client;
}

async function signUp(env: TestEnv, uid: string, email: string, curriculum: 'us_travel' | 'opic' = 'us_travel'): Promise<AuthedRequest> {
  const client = await signUpReal(env, uid, email, curriculum);
  open.push(client);
  return client;
}

const errorOf = async (response: Response): Promise<string> => ((await response.json()) as { error: string }).error;

async function seedRealAccounts(env: TestEnv, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await env.seedAccount({ uid: `real-${i}`, kind: 'real', email: `real-${i}@example.test` });
  }
}

describe('acceptance 1: invite list, real-account cap, disabled', () => {
  it('a login without an invite is 403 NOT_INVITED and writes nothing', async () => {
    const env = createTestEnv();
    const client = await authed(env, 'u1', 'stranger@example.test');
    const before = env.store.writes.length;
    const response = await client.post('/api/account', { curriculum: 'us_travel' });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'NOT_INVITED', message_ko: expect.any(String) });
    expect(env.store.writes).toHaveLength(before);
    expect(env.store.peek('accounts/u1')).toBeNull();
  });

  it('compares emails in lowercase: an invite for a mixed-case address admits the lowercase login and vice versa', async () => {
    const env = createTestEnv();
    // 운영자가 대소문자·공백이 섞인 이메일을 내부 API로 등록한다.
    const registrar = await env.anonymousRequest();
    open.push(registrar);
    const invite = await registrar.post('/internal/beta-invites', { email: '  Kim.Student@Example.TEST ' }, { headers: { 'X-Internal-Secret': env.internalSecret } });
    expect(invite.status).toBe(201);
    expect(env.store.peek('beta_invites/kim.student@example.test')).not.toBeNull();

    const client = await authed(env, 'u1', 'KIM.STUDENT@EXAMPLE.TEST');
    const response = await client.post('/api/account', { curriculum: 'us_travel' });
    expect(response.status).toBe(201);
    expect((env.store.peek('accounts/u1') as { email: string }).email).toBe('kim.student@example.test');
  });

  it('the 12th real account is rejected with 403 ACCOUNT_LIMIT while the 11th is allowed', async () => {
    const env = createTestEnv();
    await seedRealAccounts(env, REAL_ACCOUNT_LIMIT - 1);
    const eleventh = await authed(env, 'u-11', 'eleven@example.test');
    await seedInvite(env, 'eleven@example.test');
    expect((await eleventh.post('/api/account', { curriculum: 'us_travel' })).status).toBe(201);
    expect(env.store.peekCountWhere('accounts', 'kind', 'real')).toBe(REAL_ACCOUNT_LIMIT);

    await seedInvite(env, 'twelve@example.test');
    const twelfth = await authed(env, 'u-12', 'twelve@example.test');
    const before = env.store.writes.length;
    const response = await twelfth.post('/api/account', { curriculum: 'us_travel' });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe('ACCOUNT_LIMIT');
    expect(env.store.writes).toHaveLength(before);
    expect(env.store.peek('accounts/u-12')).toBeNull();
  });

  it('test accounts do not count toward the cap', async () => {
    const env = createTestEnv();
    for (let i = 0; i < 15; i += 1) {
      await env.seedAccount({ uid: `qa-${i}`, kind: 'test' });
    }
    await seedRealAccounts(env, REAL_ACCOUNT_LIMIT - 1);
    await seedInvite(env, 'last@example.test');
    const client = await authed(env, 'u-last', 'last@example.test');
    expect((await client.post('/api/account', { curriculum: 'opic' })).status).toBe(201);
  });

  it('status=disabled rejects every /api route with 403 ACCOUNT_DISABLED', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test', status: 'disabled' });
    const client = await authed(env, 'u1');
    const calls: Array<[string, () => Promise<Response>]> = [
      ['GET /api/home', () => client.get('/api/home')],
      ['POST /api/home/seen', () => client.post('/api/home/seen', { t_home_ready_ms: 5 })],
      ['POST /api/account', () => client.post('/api/account', { curriculum: 'us_travel' })],
      ['POST /api/account/consent', () => client.post('/api/account/consent', { consent_version: CONSENT_VERSION })],
      ['POST /api/account/consent/withdraw', () => client.post('/api/account/consent/withdraw', {})],
      ['POST /api/account/curriculum', () => client.post('/api/account/curriculum', { curriculum: 'opic' })],
      ['GET /api/anything-else', () => client.get('/api/anything-else')],
    ];
    const before = env.store.writes.length;
    for (const [name, call] of calls) {
      const response = await call();
      expect(response.status, name).toBe(403);
      expect(await errorOf(response), name).toBe('ACCOUNT_DISABLED');
    }
    expect(env.store.writes).toHaveLength(before);
  });

  it('a session without an account gets 404 NOT_FOUND from account-bound routes', async () => {
    const env = createTestEnv();
    const client = await authed(env, 'u1');
    for (const call of [
      () => client.get('/api/home'),
      () => client.post('/api/home/seen', { t_home_ready_ms: 5 }),
      () => client.post('/api/account/consent', { consent_version: CONSENT_VERSION }),
      () => client.post('/api/account/curriculum', { curriculum: 'opic' }),
    ]) {
      const response = await call();
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toBe('NOT_FOUND');
    }
  });
});

describe('acceptance 3: signup creates the account, 2 Progress and 2 Plan in one transaction', () => {
  it('writes exactly 5 documents with empty progress and default 0/0/1 plans', async () => {
    const env = createTestEnv({ now: '2026-12-03T16:30:00.000Z' });
    await seedInvite(env, 'u1@example.test');
    const client = await authed(env, 'u1', 'u1@example.test');
    env.store.resetWrites();

    const response = await client.post('/api/account', { curriculum: 'opic' });
    expect(response.status).toBe(201);
    expect(env.store.writes.map((write) => `${write.op} ${write.path}`).sort()).toEqual([
      'create accounts/u1',
      'create accounts/u1/plan/opic',
      'create accounts/u1/plan/us_travel',
      'create accounts/u1/progress/opic',
      'create accounts/u1/progress/us_travel',
    ]);
    const entry = env.requestLogs().at(-1) as { fs_writes: number; method: string };
    expect(entry.fs_writes).toBe(5);

    const account = env.store.peek('accounts/u1') as Record<string, unknown>;
    expect(account).toMatchObject({
      uid: 'u1',
      kind: 'real',
      email: 'u1@example.test',
      timezone: 'Asia/Seoul',
      active_curriculum: 'opic',
      recording_consent_at: null,
      recording_consent_version: null,
      status: 'active',
      // 2026-12-03T16:30Z는 KST 2026-12-04 01:30이다.
      last_seen_date: '2026-12-04',
    });
    for (const curriculum of ['us_travel', 'opic']) {
      expect(env.store.peek(`accounts/u1/plan/${curriculum}`)).toMatchObject({
        uid: 'u1',
        curriculum_id: curriculum,
        anchor_lesson_index: 0,
        anchor_completed_calls: 0,
        lessons_per_call: 1,
        custom_topics: [],
      });
      expect(env.store.peek(`accounts/u1/progress/${curriculum}`)).toMatchObject({
        uid: 'u1',
        curriculum_id: curriculum,
        completed_calls: 0,
        completed_lesson_count: 0,
        last_normal_call_at: null,
      });
    }
  });

  it('is atomic: if any of the five documents cannot be created nothing is written', async () => {
    const env = createTestEnv();
    await seedInvite(env, 'u1@example.test');
    // 두 번째 목록의 Plan이 이미 있으면 트랜잭션 전체가 취소되어야 한다.
    await env.store.create('accounts/u1/plan/opic', { stale: true });
    const client = await authed(env, 'u1', 'u1@example.test');
    env.store.resetWrites();
    const response = await client.post('/api/account', { curriculum: 'us_travel' });
    expect(response.status).toBe(409);
    expect(env.store.writes).toHaveLength(0);
    expect(env.store.peek('accounts/u1')).toBeNull();
    expect(env.store.peek('accounts/u1/progress/us_travel')).toBeNull();
  });

  it('answers 201 {account} without leaking uid or email', async () => {
    const env = createTestEnv();
    await seedInvite(env, 'u1@example.test');
    const client = await authed(env, 'u1', 'u1@example.test');
    const response = await client.post('/api/account', { curriculum: 'us_travel' });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { account: Record<string, unknown> };
    expect(Object.keys(body)).toEqual(['account']);
    expect(body.account).toMatchObject({ kind: 'real', active_curriculum: 'us_travel', status: 'active', recording_consent_at: null });
    expect(body.account).not.toHaveProperty('uid');
    expect(body.account).not.toHaveProperty('email');
    expect(JSON.stringify(body)).not.toContain('@example.test');
  });

  it('works for either curriculum and rejects an unknown or missing choice with 400', async () => {
    const env = createTestEnv();
    await seedInvite(env, 'u1@example.test');
    const client = await authed(env, 'u1', 'u1@example.test');
    for (const body of [{}, { curriculum: 'toeic' }, { curriculum: 'opic', extra: true }]) {
      const response = await client.post('/api/account', body);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('VALIDATION_FAILED');
    }
    expect(env.store.peek('accounts/u1')).toBeNull();
  });

  it('an invited user who already has an account gets 409 ALREADY_EXISTS and nothing is rewritten', async () => {
    const env = createTestEnv();
    const client = await signUp(env, 'u1', 'u1@example.test');
    const before = env.store.writes.length;
    const again = await client.post('/api/account', { curriculum: 'opic' });
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toBe('ALREADY_EXISTS');
    expect(env.store.writes).toHaveLength(before);
    expect((env.store.peek('accounts/u1') as { active_curriculum: string }).active_curriculum).toBe('us_travel');
  });

  it('an existing account stays 409 even if its invite is gone (account check comes first)', async () => {
    const env = createTestEnv();
    const client = await signUp(env, 'u1', 'u1@example.test');
    await env.store.delete('beta_invites/u1@example.test');
    expect((await client.post('/api/account', { curriculum: 'us_travel' })).status).toBe(409);
  });

  it('does not need any lesson content: curricula carry titles only and signup still succeeds', async () => {
    const env = createTestEnv();
    await signUp(env, 'u1', 'u1@example.test');
    expect(env.store.peek('accounts/u1/plan/us_travel')).not.toBeNull();
  });
});

describe('acceptance 4: recording consent', () => {
  it('records consent time and version with exactly one write', async () => {
    const env = createTestEnv();
    const client = await signUp(env, 'u1', 'u1@example.test');
    env.store.resetWrites();
    const response = await client.post('/api/account/consent', { consent_version: CONSENT_VERSION });
    expect(response.status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]).toMatchObject({ op: 'update', path: 'accounts/u1' });
    const account = env.store.peek('accounts/u1') as Record<string, unknown>;
    expect(account.recording_consent_version).toBe(CONSENT_VERSION);
    expect(account.recording_consent_at).toBeDefined();
    expect(Object.keys(env.store.writes[0]?.data ?? {}).sort()).toEqual(['recording_consent_at', 'recording_consent_version']);
  });

  it('rejects any version other than the current one with 400 VALIDATION_FAILED', async () => {
    const env = createTestEnv();
    const client = await signUp(env, 'u1', 'u1@example.test');
    env.store.resetWrites();
    for (const body of [{ consent_version: 'consent-v0' }, { consent_version: '' }, {}, { consent_version: CONSENT_VERSION, x: 1 }]) {
      const response = await client.post('/api/account/consent', body);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('VALIDATION_FAILED');
    }
    expect(env.store.writes).toHaveLength(0);
  });
});

describe('acceptance 7: curriculum switch', () => {
  it('changes only active_curriculum and active_curriculum_changed_at with one write; the other Progress and Plan stay', async () => {
    const env = createTestEnv();
    const client = await signUp(env, 'u1', 'u1@example.test', 'us_travel');
    const snapshot = Object.fromEntries(env.store.paths().map((path) => [path, env.store.peek(path)]));
    env.clock.advanceBy(3_600_000);
    env.store.resetWrites();

    const response = await client.post('/api/account/curriculum', { curriculum: 'opic' });
    expect(response.status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]?.path).toBe('accounts/u1');
    expect(Object.keys(env.store.writes[0]?.data ?? {}).sort()).toEqual(['active_curriculum', 'active_curriculum_changed_at']);
    expect((env.requestLogs().at(-1) as { fs_writes: number }).fs_writes).toBe(1);

    const after = env.store.peek('accounts/u1') as Record<string, unknown>;
    const before = snapshot['accounts/u1'] as Record<string, unknown>;
    expect(after.active_curriculum).toBe('opic');
    expect(after.active_curriculum_changed_at).not.toEqual(before.active_curriculum_changed_at);
    for (const key of Object.keys(before)) {
      if (key !== 'active_curriculum' && key !== 'active_curriculum_changed_at') {
        expect(after[key], key).toEqual(before[key]);
      }
    }
    for (const path of env.store.paths().filter((p) => p !== 'accounts/u1')) {
      expect(env.store.peek(path), path).toEqual(snapshot[path]);
    }
  });

  it('switching to the already-active curriculum writes nothing; an unknown id is 400', async () => {
    const env = createTestEnv();
    const client = await signUp(env, 'u1', 'u1@example.test', 'us_travel');
    env.store.resetWrites();
    expect((await client.post('/api/account/curriculum', { curriculum: 'us_travel' })).status).toBe(204);
    expect(env.store.writes).toHaveLength(0);
    const bad = await client.post('/api/account/curriculum', { curriculum: 'toeic' });
    expect(bad.status).toBe(400);
    expect(await errorOf(bad)).toBe('VALIDATION_FAILED');
  });
});
