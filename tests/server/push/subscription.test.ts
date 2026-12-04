import { afterEach, describe, expect, it } from 'vitest';
import { pushSubKey } from '../../../server/lib/keys.js';
import { listActiveSubscriptions } from '../../../server/modules/account/pushSubs.js';
import { createTestEnv, TEST_VAPID_PUBLIC_KEY, type TestEnv, type TestEnvOptions } from '../../helpers/createTestEnv.js';
import { closeAll, clientFor } from '../../helpers/endFixtures.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import { PUSH_DATE, endpointFor, fakeKeys, lectureOf, postDeliveriesRun, seedPushLecture, subDoc } from '../../helpers/pushFixtures.js';

const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  for (const env of envs.splice(0)) env.dispose();
});

function makeEnv(options: TestEnvOptions = {}): TestEnv {
  const env = createTestEnv({ now: kstAt(PUSH_DATE, '07:00'), ...options });
  envs.push(env);
  return env;
}

const subscribeBody = (endpoint: string, seed: string, ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)') => ({ endpoint, keys: fakeKeys(seed), ua });

function pushSubPaths(env: TestEnv, uid: string): string[] {
  return env.store.paths().filter((path) => path.startsWith(`accounts/${uid}/push_subs/`));
}

describe('S5-1 API-29 구독 저장 (수용 7)', () => {
  it('sha256(endpoint) 문서 1개에 저장하고 204. 같은 endpoint 재구독은 같은 문서를 덮어쓴다(문서 1개)', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const client = await clientFor(env, 'u1');
    const endpoint = endpointFor('u1', 1);
    const first = await client.post('/api/push/subscribe', subscribeBody(endpoint, 'v1'));
    expect(first.status).toBe(204);
    expect(pushSubPaths(env, 'u1')).toEqual([`accounts/u1/push_subs/${pushSubKey(endpoint)}`]);
    expect(pushSubKey(endpoint)).toMatch(/^[0-9a-f]{64}$/);
    expect(subDoc(env, 'u1', endpoint)).toMatchObject({ endpoint, p256dh: 'P256DH_v1', auth: 'AUTH_v1', status: 'active', last_ok_at: null });

    // 소멸 표시가 붙은 뒤 같은 endpoint로 새 키 재구독 → 같은 문서가 새 키·active.
    await env.store.update(`accounts/u1/push_subs/${pushSubKey(endpoint)}`, { status: 'gone' });
    const again = await client.post('/api/push/subscribe', subscribeBody(endpoint, 'v2'));
    expect(again.status).toBe(204);
    expect(pushSubPaths(env, 'u1')).toHaveLength(1);
    expect(subDoc(env, 'u1', endpoint)).toMatchObject({ p256dh: 'P256DH_v2', auth: 'AUTH_v2', status: 'active' });
  });

  it('기기마다(다른 endpoint) 문서가 따로 생긴다', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const client = await clientFor(env, 'u1');
    await client.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 1), 'a'));
    await client.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 2), 'b'));
    expect(pushSubPaths(env, 'u1')).toHaveLength(2);
    expect((await listActiveSubscriptions(env.store, 'u1')).map((sub) => sub.endpoint).sort()).toEqual([endpointFor('u1', 1), endpointFor('u1', 2)]);
  });

  it('형식이 틀리면 400이고 아무것도 쓰지 않는다(https 아님, 키 없음, 모르는 필드, 너무 긴 ua)', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const client = await clientFor(env, 'u1');
    const bad: unknown[] = [
      subscribeBody('http://push.example.test/insecure', 'x'),
      subscribeBody('not a url', 'x'),
      { endpoint: endpointFor('u1', 1), ua: 'x' },
      { endpoint: endpointFor('u1', 1), keys: { p256dh: '', auth: 'A' }, ua: 'x' },
      { ...subscribeBody(endpointFor('u1', 1), 'x'), extra: true },
      subscribeBody(endpointFor('u1', 1), 'x', 'u'.repeat(513)),
    ];
    for (const body of bad) {
      const response = await client.post('/api/push/subscribe', body);
      expect(response.status).toBe(400);
    }
    expect(pushSubPaths(env, 'u1')).toEqual([]);
  });

  it('세션이 없으면 401, CSRF가 없으면 403', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const anonymous = await env.anonymousRequest();
    const noSession = await anonymous.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 1), 'x'), { headers: { Origin: env.allowedOrigin } });
    expect(noSession.status).toBe(401);
    await anonymous.close();
    const noCsrf = await env.authedRequest('u1', { csrf: 'missing' });
    expect((await noCsrf.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 1), 'x'))).status).toBe(403);
    await noCsrf.close();
    expect(pushSubPaths(env, 'u1')).toEqual([]);
  });

  it('endpoint·키 값은 로그에 남지 않는다', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const client = await clientFor(env, 'u1');
    await client.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 1), 'secretseed'));
    const text = env.logs.join('\n');
    expect(text).not.toContain(endpointFor('u1', 1));
    expect(text).not.toContain('P256DH_secretseed');
    expect(text).not.toContain('AUTH_secretseed');
  });
});

describe('S5-1 API-30 해지 (수용 7)', () => {
  it('해지하면 구독 문서가 지워지고 발송 대상 구독이 0개가 된다(그날 강의는 no_subscription)', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    const client = await clientFor(env, 'u1');
    const endpoint = endpointFor('u1', 1);
    await client.post('/api/push/subscribe', subscribeBody(endpoint, 'a'));
    expect(await listActiveSubscriptions(env.store, 'u1')).toHaveLength(1);
    const response = await client.post('/api/push/unsubscribe', { endpoint });
    expect(response.status).toBe(204);
    expect(pushSubPaths(env, 'u1')).toEqual([]);
    expect(await listActiveSubscriptions(env.store, 'u1')).toHaveLength(0);
    const run = await postDeliveriesRun(env);
    expect(run.json).toMatchObject({ sent: 0, skipped: 1 });
    expect(env.push.calls).toHaveLength(0);
    expect(lectureOf(env, 'u1').delivery_skipped).toBe('no_subscription');
  });

  it('여러 기기 중 하나만 해지하면 남은 기기로만 보낸다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    const client = await clientFor(env, 'u1');
    await client.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 1), 'a'));
    await client.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 2), 'b'));
    await client.post('/api/push/unsubscribe', { endpoint: endpointFor('u1', 1) });
    await postDeliveriesRun(env);
    expect(env.push.calls.map((call) => call.endpoint)).toEqual([endpointFor('u1', 2)]);
  });

  it('없는 구독 해지도 204, 형식이 틀리면 400', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const client = await clientFor(env, 'u1');
    expect((await client.post('/api/push/unsubscribe', { endpoint: endpointFor('u1', 9) })).status).toBe(204);
    expect((await client.post('/api/push/unsubscribe', { endpoint: 'ftp://x' })).status).toBe(400);
    expect((await client.post('/api/push/unsubscribe', {})).status).toBe(400);
  });

  it('남의 endpoint를 해지해도 그 사람 구독은 그대로다(uid는 세션에서만)', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    await env.seedAccount({ uid: 'u2' });
    const owner = await clientFor(env, 'u2');
    await owner.post('/api/push/subscribe', subscribeBody(endpointFor('u2', 1), 'z'));
    const other = await clientFor(env, 'u1');
    expect((await other.post('/api/push/unsubscribe', { endpoint: endpointFor('u2', 1) })).status).toBe(204);
    expect(await listActiveSubscriptions(env.store, 'u2')).toHaveLength(1);
  });
});

describe('S5-1 VAPID 공개 키 조회', () => {
  it('로그인한 사용자에게 공개 키만 준다. 푸시 미설정이면 503', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'u1' });
    const client = await clientFor(env, 'u1');
    const response = await client.get('/api/push/vapid-public-key');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ public_key: TEST_VAPID_PUBLIC_KEY });
    const noPush = makeEnv({ noPush: true });
    await noPush.seedAccount({ uid: 'u1' });
    const noPushClient = await clientFor(noPush, 'u1');
    expect((await noPushClient.get('/api/push/vapid-public-key')).status).toBe(503);
    // 구독 저장은 어댑터와 무관하게 된다.
    expect((await noPushClient.post('/api/push/subscribe', subscribeBody(endpointFor('u1', 1), 'a'))).status).toBe(204);
  });
});
