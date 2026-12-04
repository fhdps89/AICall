import { afterEach, describe, expect, it, vi } from 'vitest';
import { REAL_ACCOUNT_LIMIT } from '../../../server/config/caps.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function internal(env: TestEnv): Promise<{ client: AuthedRequest; call: (path: string, body: unknown, secret?: string | null) => Promise<Response> }> {
  const client = await env.anonymousRequest();
  open.push(client);
  return {
    client,
    call: (path, body, secret = env.internalSecret) =>
      client.post(path, body, { headers: secret === null ? {} : { 'X-Internal-Secret': secret } }),
  };
}

const bodyOf = async (response: Response): Promise<Record<string, unknown>> => (await response.json()) as Record<string, unknown>;

describe('internal secret check (404, never reveals existence)', () => {
  it('answers 404 with an identical body for a missing, wrong or wrong-length secret and on unknown paths', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    const before = env.store.writes.length;
    const bodies: unknown[] = [];
    for (const secret of [null, '', 'wrong', `${env.internalSecret}x`, env.internalSecret.slice(0, -1)]) {
      const response = await call('/internal/test-accounts', { email: 'qa@example.test' }, secret);
      expect(response.status, String(secret)).toBe(404);
      bodies.push(await response.json());
    }
    const unknownPath = await call('/internal/does-not-exist', {}, 'wrong');
    expect(unknownPath.status).toBe(404);
    bodies.push(await unknownPath.json());
    const rightSecretUnknownPath = await call('/internal/does-not-exist', {});
    expect(rightSecretUnknownPath.status).toBe(404);
    bodies.push(await rightSecretUnknownPath.json());
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(env.store.writes).toHaveLength(before);
    expect(env.store.peek('beta_invites/qa@example.test')).toBeNull();
  });

  it('checks the secret before parsing the body: malformed JSON without the secret is 404, with the secret it is 400', async () => {
    const env = createTestEnv();
    const client = await env.anonymousRequest();
    open.push(client);
    const send = (secret: string | null, body: string, type = 'application/json'): Promise<Response> =>
      fetch(`${client.baseUrl}/internal/test-accounts`, {
        method: 'POST',
        headers: { 'Content-Type': type, ...(secret === null ? {} : { 'X-Internal-Secret': secret }) },
        body,
      });
    const withoutSecret = await send(null, '{"email": ');
    expect(withoutSecret.status).toBe(404);
    const wrongSecret = await send('wrong', '{"email": ');
    expect(wrongSecret.status).toBe(404);
    expect(await withoutSecret.json()).toEqual(await wrongSecret.json());
    expect((await send(null, '{"email":"' + 'x'.repeat(20_000) + '"}')).status).toBe(404);
    expect((await send(env.internalSecret, '{"email": ')).status).toBe(400);
    expect(env.store.paths()).toEqual([]);
  });

  it('a GET without the secret is also 404', async () => {
    const env = createTestEnv();
    const { client } = await internal(env);
    expect((await client.get('/internal/test-accounts')).status).toBe(404);
  });

  it('keeps the secret out of the logs and responses', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    const response = await call('/internal/beta-invites', { email: 'a@example.test' });
    expect(await response.text()).not.toContain(env.internalSecret);
    await call('/internal/beta-invites', { email: 'b@example.test' }, env.internalSecret.toUpperCase());
    expect(env.logs.join('\n')).not.toContain(env.internalSecret);
    expect(env.logs.join('\n')).not.toContain(env.internalSecret.toUpperCase());
  });
});

describe('acceptance 6: more than 10 secret failures per minute raise INTERNAL_AUTH_FAILED', () => {
  const alertDocs = (env: TestEnv): Array<Record<string, unknown>> =>
    env.store.paths().filter((path) => path.startsWith('ops_alerts/')).map((path) => env.store.peek(path) as Record<string, unknown>);

  it('10 failures in a minute raise nothing, the 11th raises one alert (still 404), further failures add no document', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    for (let i = 1; i <= 10; i += 1) {
      expect((await call('/internal/jobs/media/run', {}, `wrong-${i}`)).status).toBe(404);
    }
    expect(alertDocs(env)).toEqual([]);
    const eleventh = await call('/internal/jobs/media/run', {}, 'wrong-11');
    expect(eleventh.status).toBe(404);
    expect(await eleventh.json()).toEqual({ error: 'NOT_FOUND', message_ko: '찾을 수 없습니다.' });
    expect(alertDocs(env)).toMatchObject([{ code: 'INTERNAL_AUTH_FAILED', date: '2026-12-03', account_kind: 'real' }]);
    expect(env.store.paths()).toContain('ops_alerts/2026-12-03_INTERNAL_AUTH_FAILED');
    for (let i = 0; i < 5; i += 1) {
      await call('/internal/test-accounts', { email: 'a@example.test' }, null);
    }
    expect(alertDocs(env)).toHaveLength(1);
    const text = JSON.stringify(alertDocs(env)) + env.logs.join('\n');
    expect(text).not.toContain(env.internalSecret);
    expect(text).not.toContain('wrong-11');
  });

  it('failures spread over more than a minute never exceed the window', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    for (let i = 0; i < 30; i += 1) {
      await call('/internal/test-accounts', { email: 'a@example.test' }, 'wrong');
      env.clock.advanceBy(7_000); // 분당 약 8.5회
    }
    expect(alertDocs(env)).toEqual([]);
  });

  it('successful calls do not count, and unknown paths with the right secret do not count', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    for (let i = 0; i < 15; i += 1) {
      await call('/internal/does-not-exist', {});
    }
    for (let i = 0; i < 9; i += 1) {
      await call('/internal/beta-invites', { email: `u${i}@example.test` });
    }
    for (let i = 0; i < 10; i += 1) {
      await call('/internal/beta-invites', { email: 'x@example.test' }, 'wrong');
    }
    expect(alertDocs(env)).toEqual([]);
  });

  it('a failure on the same date after the window restarts does not add a second document', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    for (let i = 0; i < 12; i += 1) {
      await call('/internal/test-accounts', { email: 'a@example.test' }, 'wrong');
    }
    env.clock.advanceBy(5 * 60_000);
    for (let i = 0; i < 12; i += 1) {
      await call('/internal/test-accounts', { email: 'a@example.test' }, 'wrong');
    }
    expect(alertDocs(env)).toHaveLength(1);
  });
});

describe('API-50 POST /internal/beta-invites', () => {
  it('creates the invite under the lowercase address with one write, 409 when it exists', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    env.store.resetWrites();
    const created = await call('/internal/beta-invites', { email: ' Friend@Example.TEST ' });
    expect(created.status).toBe(201);
    expect(env.store.writes.map((write) => `${write.op} ${write.path}`)).toEqual(['create beta_invites/friend@example.test']);
    expect(env.store.peek('beta_invites/friend@example.test')).toMatchObject({ email_lower: 'friend@example.test' });
    expect((env.requestLogs().at(-1) as { fs_writes: number }).fs_writes).toBe(1);

    const again = await call('/internal/beta-invites', { email: 'friend@example.test' });
    expect(again.status).toBe(409);
    expect((await bodyOf(again)).error).toBe('ALREADY_EXISTS');
    expect(env.store.writes).toHaveLength(1);
  });

  it('is 409 when a test account already has that address (even if the case differs)', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    expect((await call('/internal/test-accounts', { email: 'qa@example.test' })).status).toBe(201);
    env.store.resetWrites();
    const response = await call('/internal/beta-invites', { email: 'QA@example.test' });
    expect(response.status).toBe(409);
    expect((await bodyOf(response)).error).toBe('ALREADY_EXISTS');
    expect(env.store.writes).toHaveLength(0);
    expect(env.store.peek('beta_invites/qa@example.test')).toBeNull();
  });

  it('rejects bad emails and extra fields with 400', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    for (const body of [{}, { email: 'not-an-email' }, { email: 5 }, { email: 'a@example.test', note: 'x' }, { email: '' }]) {
      const response = await call('/internal/beta-invites', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect((await bodyOf(response)).error).toBe('VALIDATION_FAILED');
    }
  });
});

describe('acceptance 5: API-49 POST /internal/test-accounts', () => {
  it('creates a kind=test account with 5 writes and answers 201 {uid}', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    env.store.resetWrites();
    const response = await call('/internal/test-accounts', { email: 'QA.One@Example.test' });
    expect(response.status).toBe(201);
    const body = await bodyOf(response);
    expect(Object.keys(body)).toEqual(['uid']);
    const uid = body.uid as string;
    expect(uid).toMatch(/^mock-[0-9a-f]{20}$/);

    expect(env.store.writes.map((write) => `${write.op} ${write.path}`).sort()).toEqual([
      `create accounts/${uid}`,
      `create accounts/${uid}/plan/opic`,
      `create accounts/${uid}/plan/us_travel`,
      `create accounts/${uid}/progress/opic`,
      `create accounts/${uid}/progress/us_travel`,
    ]);
    expect(env.store.peek(`accounts/${uid}`)).toMatchObject({ kind: 'test', email: 'qa.one@example.test', status: 'active' });
    // 초대 명단에는 아무것도 쓰지 않는다.
    expect(env.store.paths().filter((path) => path.startsWith('beta_invites/'))).toEqual([]);
  });

  it('is 409 when the account exists, also for an address that differs only by case', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    expect((await call('/internal/test-accounts', { email: 'qa@example.test' })).status).toBe(201);
    env.store.resetWrites();
    const again = await call('/internal/test-accounts', { email: 'QA@example.test' });
    expect(again.status).toBe(409);
    expect((await bodyOf(again)).error).toBe('ALREADY_EXISTS');
    expect(env.store.writes).toHaveLength(0);
  });

  it('is 409 when the address is already on the invite list, and creates neither an account nor an auth user', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    expect((await call('/internal/beta-invites', { email: 'Friend@Example.test' })).status).toBe(201);
    env.store.resetWrites();
    const created = vi.spyOn(env.auth, 'getOrCreateUserByEmail');
    const response = await call('/internal/test-accounts', { email: 'friend@example.test' });
    expect(response.status).toBe(409);
    expect((await bodyOf(response)).error).toBe('ALREADY_EXISTS');
    expect(created).not.toHaveBeenCalled();
    expect(env.store.writes).toHaveLength(0);
    expect(env.store.paths()).toEqual(['beta_invites/friend@example.test']);
  });

  it('logs the 7 fixed fields plus version for the call', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    await call('/internal/test-accounts', { email: 'qa@example.test' });
    const entry = env.requestLogs().at(-1) as Record<string, unknown>;
    for (const field of ['ts', 'call_id', 'account_kind', 'stage', 'status', 'latency_ms', 'cost_usd', 'version']) {
      expect(entry, field).toHaveProperty(field);
    }
    expect(entry).toMatchObject({ account_kind: 'test', stage: 'request', status: '201', version: 'test', fs_writes: 5 });
    expect(entry.uid).toMatch(/^[0-9a-f]{8}$/);
    expect(env.logs.join('\n')).not.toContain('example.test');
  });

  it('is unlimited: it works with the real-account cap already full, and does not count toward it', async () => {
    const env = createTestEnv();
    for (let i = 0; i < REAL_ACCOUNT_LIMIT; i += 1) {
      await env.seedAccount({ uid: `real-${i}`, kind: 'real', email: `real-${i}@example.test` });
    }
    const { call } = await internal(env);
    for (let i = 0; i < 3; i += 1) {
      expect((await call('/internal/test-accounts', { email: `qa-${i}@example.test` })).status).toBe(201);
    }
    expect(env.store.peekCountWhere('accounts', 'kind', 'real')).toBe(REAL_ACCOUNT_LIMIT);
    expect(env.store.peekCountWhere('accounts', 'kind', 'test')).toBe(3);
  });

  it('the account it makes can use the API without an invite (session uid = returned uid)', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    const { uid } = (await bodyOf(await call('/internal/test-accounts', { email: 'qa@example.test' }))) as { uid: string };
    const client = await env.authedRequest(uid, { email: 'qa@example.test' });
    open.push(client);
    const home = await client.get('/api/home');
    expect(home.status).toBe(200);
    expect(((await home.json()) as { account: { kind: string } }).account.kind).toBe('test');
  });

  it('rejects malformed email bodies with 400 before touching auth or the database', async () => {
    const env = createTestEnv();
    const { call } = await internal(env);
    const before = env.store.writes.length;
    for (const body of [{}, { email: 'x' }, { email: 'qa@example.test', kind: 'real' }]) {
      expect((await call('/internal/test-accounts', body)).status).toBe(400);
    }
    expect(env.store.writes).toHaveLength(before);
  });
});

describe('S4-2 acceptance 3: the new internal routes share the secret check', () => {
  const S42_ROUTES: Array<{ method: 'GET' | 'POST'; path: string }> = [
    { method: 'POST', path: '/internal/jobs/lectures/run' },
    { method: 'POST', path: '/internal/jobs/lectures/preflight' },
    { method: 'GET', path: '/internal/status?date=2026-12-03' },
    { method: 'GET', path: '/internal/alerts' },
  ];

  it('each route is 404 with the same body for a missing or wrong secret, writes nothing (not even last_internal_run_at)', async () => {
    const env = createTestEnv();
    const client = await env.anonymousRequest();
    open.push(client);
    const bodies = new Set<string>();
    for (const route of S42_ROUTES) {
      for (const secret of [null, 'wrong']) {
        const headers: Record<string, string> = secret === null ? {} : { 'X-Internal-Secret': secret };
        const response = route.method === 'GET' ? await client.get(route.path, { headers }) : await client.post(route.path, {}, { headers });
        expect(response.status, `${route.method} ${route.path} ${String(secret)}`).toBe(404);
        bodies.add(JSON.stringify(await response.json()));
      }
    }
    expect([...bodies]).toEqual([JSON.stringify({ error: 'NOT_FOUND', message_ko: '찾을 수 없습니다.' })]);
    expect(env.store.peek('system_state/main')).toBeNull();
    expect(env.store.paths()).toEqual([]);
  });

  it('failures on these routes count toward the per-minute limit: the 11th raises INTERNAL_AUTH_FAILED once', async () => {
    const env = createTestEnv();
    const client = await env.anonymousRequest();
    open.push(client);
    for (let i = 1; i <= 11; i += 1) {
      const route = S42_ROUTES[i % S42_ROUTES.length] as { method: 'GET' | 'POST'; path: string };
      const headers = { 'X-Internal-Secret': `wrong-${i}` };
      const response = route.method === 'GET' ? await client.get(route.path, { headers }) : await client.post(route.path, {}, { headers });
      expect(response.status).toBe(404);
      if (i === 10) expect(env.store.paths().filter((path) => path.startsWith('ops_alerts/'))).toEqual([]);
    }
    expect(env.store.paths().filter((path) => path.startsWith('ops_alerts/'))).toEqual(['ops_alerts/2026-12-03_INTERNAL_AUTH_FAILED']);
  });
});
