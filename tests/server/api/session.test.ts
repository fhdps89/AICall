import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SEC } from '../../../server/config/session.js';
import { TEST_ALLOWED_ORIGIN, createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { seedInvite, signUpReal } from '../../helpers/flows.js';

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function anonymous(env: TestEnv): Promise<AuthedRequest> {
  const client = await env.anonymousRequest();
  open.push(client);
  return client;
}

async function authed(env: TestEnv, uid: string, options?: Parameters<TestEnv['authedRequest']>[1]): Promise<AuthedRequest> {
  const client = await env.authedRequest(uid, options);
  open.push(client);
  return client;
}

function signIn(env: TestEnv, client: AuthedRequest, identity: { uid: string; email: string; email_verified?: boolean; auth_time?: number }, origin: string | null = TEST_ALLOWED_ORIGIN): Promise<Response> {
  return client.post(
    '/api/session',
    { idToken: env.auth.issueIdToken(identity) },
    { headers: origin === null ? {} : { Origin: origin } },
  );
}

describe('API-01 POST /api/session', () => {
  it('issues a 14-day HttpOnly Secure SameSite=Lax session cookie and a readable csrf_token cookie', async () => {
    const env = createTestEnv();
    const client = await anonymous(env);
    const response = await signIn(env, client, { uid: 'u1', email: 'u1@example.test' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ account_exists: false });

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    const session = cookies.find((cookie) => cookie.startsWith(`${SESSION_COOKIE_NAME}=`)) as string;
    const csrf = cookies.find((cookie) => cookie.startsWith(`${CSRF_COOKIE_NAME}=`)) as string;

    // 속성 4개: HttpOnly, Secure, SameSite=Lax, 14일(Max-Age=1209600). Path=/도 확인한다.
    expect(SESSION_MAX_AGE_SEC).toBe(1209600);
    expect(session).toContain('HttpOnly');
    expect(session).toContain('Secure');
    expect(session).toContain('SameSite=Lax');
    expect(session).toContain('Max-Age=1209600');
    expect(session).toContain('Path=/');

    // CSRF 쿠키는 스크립트가 읽어야 하므로 HttpOnly가 아니다. 값은 무작위 64자 16진수.
    expect(csrf).not.toContain('HttpOnly');
    expect(csrf).toContain('Secure');
    expect(csrf).toContain('SameSite=Lax');
    expect(csrf).toMatch(/^__Host-csrf_token=[0-9a-f]{64};/);
    // __Host- 접두사 규칙: 두 쿠키 모두 Secure, Path=/, Domain 없음.
    expect(SESSION_COOKIE_NAME).toBe('__Host-onecall_session');
    expect(CSRF_COOKIE_NAME).toBe('__Host-csrf_token');
    for (const cookie of [session, csrf]) {
      expect(cookie).toMatch(/^__Host-/);
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('Path=/;');
      expect(cookie).not.toMatch(/Domain=/i);
    }
    expect(env.store.writes).toHaveLength(0);
  });

  it('draws a fresh csrf token on every login', async () => {
    const env = createTestEnv();
    const client = await anonymous(env);
    const tokens = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      const response = await signIn(env, client, { uid: 'u1', email: 'u1@example.test' });
      tokens.add((response.headers.getSetCookie().find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`)) as string).split(';')[0] as string);
    }
    expect(tokens.size).toBe(3);
  });

  it('reports account_exists=true once the account is there', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    const client = await anonymous(env);
    const response = await signIn(env, client, { uid: 'u1', email: 'u1@example.test' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ account_exists: true });
  });

  it('rejects a foreign, look-alike or missing Origin with 403 CSRF_FAILED and sets no cookie', async () => {
    const env = createTestEnv();
    const client = await anonymous(env);
    for (const origin of ['https://evil.example.test', `${TEST_ALLOWED_ORIGIN}.evil.test`, 'http://onecall.example.test', null]) {
      const response = await signIn(env, client, { uid: 'u1', email: 'u1@example.test' }, origin);
      expect(response.status, String(origin)).toBe(403);
      expect(((await response.json()) as { error: string }).error).toBe('CSRF_FAILED');
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it('rejects invalid ID tokens, unverified emails and malformed bodies', async () => {
    const env = createTestEnv();
    const client = await anonymous(env);
    const headers = { Origin: TEST_ALLOWED_ORIGIN };

    const bad = await client.post('/api/session', { idToken: 'not-a-token' }, { headers });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: 'INVALID_TOKEN', message_ko: expect.any(String) });
    expect(bad.headers.getSetCookie()).toEqual([]);

    const unverified = await signIn(env, client, { uid: 'u1', email: 'u1@example.test', email_verified: false });
    expect(unverified.status).toBe(401);

    for (const body of [{}, { idToken: '' }, { idToken: 5 }, { idToken: 'x', extra: 1 }]) {
      const response = await client.post('/api/session', body, { headers });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe('VALIDATION_FAILED');
    }

    const malformed = await fetch(`${client.baseUrl}/api/session`, {
      method: 'POST',
      headers: { Origin: TEST_ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(malformed.status).toBe(400);
  });

  it('gives no session to a disabled account', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test', status: 'disabled' });
    const client = await anonymous(env);
    const response = await signIn(env, client, { uid: 'u1', email: 'u1@example.test' });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toBe('ACCOUNT_DISABLED');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('the cookies it issues authenticate later requests: login → sign up with the csrf cookie value → /api/home', async () => {
    const env = createTestEnv();
    await seedInvite(env, 'u1@example.test');
    const client = await anonymous(env);
    const login = await signIn(env, client, { uid: 'u1', email: 'u1@example.test' });
    const pairs = login.headers.getSetCookie().map((cookie) => (cookie.split(';')[0] as string).split('='));
    const cookieHeader = pairs.map(([name, value]) => `${name}=${value}`).join('; ');
    const csrfValue = pairs.find(([name]) => name === CSRF_COOKIE_NAME)?.[1] as string;

    const signup = await fetch(`${client.baseUrl}/api/account`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrfValue, Origin: TEST_ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ curriculum: 'us_travel' }),
    });
    expect(signup.status).toBe(201);
    const home = await fetch(`${client.baseUrl}/api/home`, { headers: { Cookie: cookieHeader } });
    expect(home.status).toBe(200);
  });
});

describe('session cookie checks on /api routes', () => {
  it('401 without a session, with a forged cookie, with an expired cookie and after revocation', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });

    const none = await authed(env, 'u1', { noSession: true });
    expect((await none.get('/api/home')).status).toBe(401);
    expect((await none.post('/api/account/consent/withdraw', {})).status).toBe(401);

    const forged = await authed(env, 'u1', { sessionCookie: 'MOCK_SESSION.forged' });
    const forgedResponse = await forged.get('/api/home');
    expect(forgedResponse.status).toBe(401);
    expect(await forgedResponse.json()).toEqual({ error: 'INVALID_TOKEN', message_ko: expect.any(String) });

    // 만료: 14일 뒤 발급분을 14일 1초 뒤에 쓴다.
    const cookie = env.auth.issueSessionCookie({ uid: 'u1', email: 'u1@example.test' }, SESSION_MAX_AGE_SEC * 1000);
    const expired = await authed(env, 'u1', { sessionCookie: cookie });
    env.clock.advanceBy((SESSION_MAX_AGE_SEC + 1) * 1000);
    expect((await expired.get('/api/home')).status).toBe(401);

    env.clock.set('2026-12-03T00:00:00.000Z');
    const fresh = env.auth.issueSessionCookie({ uid: 'u1', email: 'u1@example.test' }, SESSION_MAX_AGE_SEC * 1000);
    const revoked = await authed(env, 'u1', { sessionCookie: fresh });
    env.auth.revokeSessions('u1');
    expect((await revoked.get('/api/home')).status).toBe(401);
  });

  it('an unauthenticated mutating request gets 401 before any CSRF verdict', async () => {
    const env = createTestEnv();
    const client = await authed(env, 'u1', { noSession: true });
    expect((await client.post('/api/home/seen', { t_home_ready_ms: 1 })).status).toBe(401);
  });

  it('uid comes only from the session: body and query uid are not accepted', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    await env.seedAccount({ uid: 'u2', kind: 'real', email: 'u2@example.test' });
    const client = await authed(env, 'u1');
    const response = await client.post('/api/account/curriculum', { curriculum: 'opic', uid: 'u2' });
    expect(response.status).toBe(400);
    expect((env.store.peek('accounts/u2') as { active_curriculum: string }).active_curriculum).toBe('us_travel');
    expect(env.store.writes.filter((write) => write.path === 'accounts/u2')).toHaveLength(1); // 시딩 create뿐
  });
});

describe('CSRF double submit', () => {
  it('passes with a matching X-CSRF-Token header, fails with 403 CSRF_FAILED when it is missing or wrong', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });

    const ok = await authed(env, 'u1');
    expect((await ok.post('/api/account/consent/withdraw', {})).status).toBe(204);

    const missing = await authed(env, 'u1', { csrf: 'missing' });
    const missingResponse = await missing.post('/api/account/consent/withdraw', {});
    expect(missingResponse.status).toBe(403);
    expect(await missingResponse.json()).toEqual({ error: 'CSRF_FAILED', message_ko: expect.any(String) });

    const wrong = await authed(env, 'u1', { csrf: { header: 'some-other-token' } });
    expect((await wrong.post('/api/account/consent/withdraw', {})).status).toBe(403);

    const empty = await authed(env, 'u1', { csrf: { header: '' } });
    expect((await empty.post('/api/account/consent/withdraw', {})).status).toBe(403);
  });

  it('a rejected request writes nothing and reads nothing from Firestore', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    const before = env.store.writes.length;
    const client = await authed(env, 'u1', { csrf: 'missing' });
    expect((await client.post('/api/account/curriculum', { curriculum: 'opic' })).status).toBe(403);
    expect(env.store.writes).toHaveLength(before);
    const entry = env.requestLogs().at(-1) as { fs_reads: number; fs_writes: number };
    expect(entry).toMatchObject({ fs_reads: 0, fs_writes: 0 });
  });

  it('GET requests are not CSRF-checked', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    const client = await authed(env, 'u1', { csrf: 'missing' });
    const response = await client.get('/api/home');
    expect(response.status).not.toBe(403);
  });
});

describe('logging', () => {
  it('never writes emails, tokens or cookies to the logs', async () => {
    const env = createTestEnv();
    const client = await anonymous(env);
    const idToken = env.auth.issueIdToken({ uid: 'u1', email: 'secret.person@example.test' });
    const response = await client.post('/api/session', { idToken }, { headers: { Origin: TEST_ALLOWED_ORIGIN } });
    expect(response.status).toBe(200);
    const sessionCookie = (response.headers.getSetCookie()[0] as string).split(';')[0]?.split('=')[1] as string;
    await client.post('/api/session', { idToken: 'bad-token' }, { headers: { Origin: 'https://evil.example.test' } });

    const text = env.logs.join('\n');
    expect(env.logs.length).toBeGreaterThan(0);
    expect(text).not.toContain('secret.person');
    expect(text).not.toContain('@example.test');
    expect(text).not.toContain(idToken);
    expect(text).not.toContain(sessionCookie);
    expect(text).not.toContain('bad-token');
  });
});

describe('Origin allow-list on every state-changing /api request (CSRF hardening)', () => {
  it('rejects a missing Origin, `Origin: null` and foreign or look-alike origins with 403 CSRF_FAILED even with valid session and csrf', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test', recording_consent_at: Timestamp.fromDate(env.clock.now()), recording_consent_version: 'v' });
    for (const origin of [null, 'null', '', 'https://evil.example.test', `${TEST_ALLOWED_ORIGIN}.evil.test`, 'http://onecall.example.test', `${TEST_ALLOWED_ORIGIN}/`]) {
      const client = await authed(env, 'u1', { origin });
      const before = env.store.writes.length;
      for (const [path, body] of [
        ['/api/account/consent/withdraw', {}],
        ['/api/account/curriculum', { curriculum: 'opic' }],
        ['/api/home/seen', { t_home_ready_ms: 1 }],
      ] as const) {
        const response = await client.post(path, body);
        expect(response.status, `${String(origin)} ${path}`).toBe(403);
        expect(await response.json()).toEqual({ error: 'CSRF_FAILED', message_ko: expect.any(String) });
      }
      expect(env.store.writes, String(origin)).toHaveLength(before);
    }
    // 거부된 요청은 세션 검증이나 Firestore 읽기까지 가지 않는다.
    expect(env.requestLogs().at(-1)).toMatchObject({ status: '403', fs_reads: 0, fs_writes: 0 });
  });

  it('is checked before the session: a forged request without Origin never reaches session verification', async () => {
    const env = createTestEnv();
    const client = await authed(env, 'u1', { origin: null, sessionCookie: 'MOCK_SESSION.forged' });
    expect((await client.post('/api/account/consent/withdraw', {})).status).toBe(403);
  });

  it('applies to any non-GET method on any /api path, including unknown paths, but not to GET', async () => {
    const env = createTestEnv();
    open.push(await signUpReal(env, 'u1', 'u1@example.test'));
    const client = await authed(env, 'u1', { origin: null });
    expect((await client.post('/api/anything-else', {})).status).toBe(403);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const response = await fetch(`${client.baseUrl}/api/account`, { method, headers: { 'Content-Type': 'application/json' } });
      expect(response.status, method).toBe(403);
    }
    expect((await client.get('/api/home')).status).toBe(200);
  });

  it('accepts the allowed Origin (exact match) on POST /api/session and on authenticated writes', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    const client = await authed(env, 'u1');
    expect((await client.post('/api/account/consent/withdraw', {})).status).toBe(204);
    const anon = await anonymous(env);
    expect((await signIn(env, anon, { uid: 'u1', email: 'u1@example.test' })).status).toBe(200);
  });

  it('rejects shadowed or duplicate csrf cookies even when header and first cookie match and the Origin is allowed', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    const session = env.auth.issueSessionCookie({ uid: 'u1', email: 'u1@example.test' }, SESSION_MAX_AGE_SEC * 1000);
    // 형제 서브도메인이 더 구체적인 Path로 먼저 심은 쿠키(첫 값)와 헤더를 맞춘 위조.
    for (const cookie of [
      `${SESSION_COOKIE_NAME}=${session}; ${CSRF_COOKIE_NAME}=attacker; ${CSRF_COOKIE_NAME}=real-token`,
      `${SESSION_COOKIE_NAME}=${session}; ${CSRF_COOKIE_NAME}=attacker; ${CSRF_COOKIE_NAME}=attacker`,
      `${CSRF_COOKIE_NAME}=real-token; ${SESSION_COOKIE_NAME}=${session}; ${CSRF_COOKIE_NAME}=attacker`,
    ]) {
      const client = await authed(env, 'u1', { csrf: { header: cookie.includes('=attacker') ? 'attacker' : 'real-token' } });
      const response = await client.post('/api/account/consent/withdraw', {}, { headers: { Cookie: cookie } });
      expect(response.status, cookie).toBe(403);
      expect(((await response.json()) as { error: string }).error).toBe('CSRF_FAILED');
    }
  });

  it('a foreign Origin with a self-consistent attacker csrf cookie is still rejected', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real', email: 'u1@example.test' });
    const session = env.auth.issueSessionCookie({ uid: 'u1', email: 'u1@example.test' }, SESSION_MAX_AGE_SEC * 1000);
    const client = await authed(env, 'u1', { origin: 'https://sibling.ai.studio', csrf: { header: 'attacker' } });
    const response = await client.post('/api/account/consent/withdraw', {}, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${session}; ${CSRF_COOKIE_NAME}=attacker` } });
    expect(response.status).toBe(403);
  });
});

describe('recent sign-in requirement (auth_time)', () => {
  it('accepts an ID token signed in within 5 minutes and rejects an older one with 401 INVALID_TOKEN, by the injected clock', async () => {
    const env = createTestEnv();
    const client = await anonymous(env);
    const nowSec = Math.floor(env.clock.now().getTime() / 1000);
    const identity = { uid: 'u1', email: 'u1@example.test' };

    expect((await signIn(env, client, { ...identity, auth_time: nowSec - 299 })).status).toBe(200);
    expect((await signIn(env, client, { ...identity, auth_time: nowSec - 300 })).status).toBe(200);
    const stale = await signIn(env, client, { ...identity, auth_time: nowSec - 301 });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: 'INVALID_TOKEN', message_ko: expect.any(String) });
    expect(stale.headers.getSetCookie()).toEqual([]);

    // 같은 토큰이라도 시계가 5분 넘게 흐르면 거부된다.
    const token = env.auth.issueIdToken(identity);
    env.clock.advanceBy(5 * 60 * 1000 + 1000);
    const late = await client.post('/api/session', { idToken: token }, { headers: { Origin: TEST_ALLOWED_ORIGIN } });
    expect(late.status).toBe(401);
  });
});

describe('request log path', () => {
  it('logs baseUrl + route template for matched routes and baseUrl for requests stopped in middleware, never the raw path', async () => {
    const env = createTestEnv();
    open.push(await signUpReal(env, 'u1', 'u1@example.test'));
    env.logs.length = 0;
    const client = await authed(env, 'u1');
    const none = await authed(env, 'u1', { noSession: true });
    const bad = await authed(env, 'u1', { csrf: 'missing' });

    await client.get('/api/home');
    await client.post('/api/home/seen', { t_home_ready_ms: 1 });
    await none.get('/api/who.is/someone@example.test');
    await bad.post('/api/account/curriculum', { curriculum: 'opic' });
    const foreign = await authed(env, 'u1', { origin: 'https://evil.example.test' });
    await foreign.post('/api/secret@example.test/x', {});
    const anon = await anonymous(env);
    await signIn(env, anon, { uid: 'u1', email: 'u1@example.test' });
    await anon.post('/internal/beta-invites', {}, { headers: { 'X-Internal-Secret': 'wrong' } });
    await anon.get('/nowhere/someone@example.test');

    const entries = env.requestLogs() as Array<{ status: string; method: string; path: string }>;
    expect(entries.map((entry) => `${entry.method} ${entry.status} ${entry.path}`)).toEqual([
      'GET 200 /api/home',
      'POST 204 /api/home/seen',
      'GET 401 /api',
      'POST 403 /api',
      'POST 403 /api',
      'POST 200 /api/session',
      'POST 404 /internal',
      'GET 404 (unmatched)',
    ]);
    expect(env.logs.join('\n')).not.toContain('someone@example.test');
    expect(env.logs.join('\n')).not.toContain('secret@example.test');
  });
});
