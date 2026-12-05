import { describe, expect, it, vi } from 'vitest';
import {
  PUSH_NOTICE,
  enablePushWith as enablePush,
  type PushDeps,
  type PushFailure,
  type PermissionResult,
  type PushRegistrationLike,
  type PushSubscriptionLike,
} from '../../../client/src/push/enablePush.js';

// QA 95행: 「알림 켜기」를 눌러도 반응이 없던 원인은 허용 창이 닫힌 결과(default)·시간 초과·구독 실패가 안내 없이 not_subscribed로만 끝난 것.
// 단계마다 사용자에게 보이는 문구(notice)가 나오는지 가짜 브라우저로 고정한다.

const VAPID_KEY = 'BAUQ-A_B'; // base64url, 디코드하면 바이트가 있다
const SUB: PushSubscriptionLike = { endpoint: 'https://push.example/abc', toJSON: () => ({ keys: { p256dh: 'p256', auth: 'au' } }) };

function registration(overrides: Partial<PushRegistrationLike['pushManager']> = {}): PushRegistrationLike {
  return { pushManager: { getSubscription: async () => null, subscribe: async () => SUB, ...overrides } };
}

function deps(overrides: Partial<PushDeps> = {}): PushDeps & { warns: Array<[PushFailure, string]> } {
  const warns: Array<[PushFailure, string]> = [];
  return {
    supported: true,
    requestPermission: async () => 'granted',
    registerWorker: async () => registration(),
    fetchVapidKey: async () => VAPID_KEY,
    saveSubscription: async () => undefined,
    userAgent: 'test-agent',
    timeouts: { permission: 30, step: 30 },
    warn: (failure, name) => warns.push([failure, name]),
    ...overrides,
    warns,
  };
}

/** lib/api의 ApiRequestError와 같은 모양(status·messageKo)의 오류. */
const apiError = (status: number, messageKo: string): Error => Object.assign(new Error('API'), { status, messageKo });

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('S6 알림 켜기(enablePush): 단계마다 결과를 사용자에게 알린다', () => {
  it('성공하면 subscribed이고 안내 문구는 없다. 서버에는 주소·키·UA만 한 번 저장한다', async () => {
    const save = vi.fn(async () => undefined);
    const subscribe = vi.fn(async () => SUB);
    const d = deps({ saveSubscription: save, registerWorker: async () => registration({ subscribe }) });
    expect(await enablePush(d)).toEqual({ state: 'subscribed', notice: null });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ endpoint: SUB.endpoint, keys: { p256dh: 'p256', auth: 'au' }, ua: 'test-agent' });
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: expect.any(Uint8Array) });
    expect(d.warns).toEqual([]);
  });

  it('이미 구독이 있으면 새로 구독하지 않고 그 구독을 서버에 다시 저장한다', async () => {
    const subscribe = vi.fn(async () => SUB);
    const save = vi.fn(async () => undefined);
    const d = deps({ saveSubscription: save, registerWorker: async () => registration({ getSubscription: async () => SUB, subscribe }) });
    expect((await enablePush(d)).state).toBe('subscribed');
    expect(subscribe).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('미지원 브라우저는 unsupported(권한 요청을 하지 않는다)', async () => {
    const request = vi.fn(async () => 'granted' as PermissionResult);
    expect(await enablePush(deps({ supported: false, requestPermission: request }))).toEqual({ state: 'unsupported', notice: null });
    expect(request).not.toHaveBeenCalled();
  });

  it('권한 거부(denied)는 denied 상태로 알려 준다(화면의 차단 안내 문구가 뜬다)', async () => {
    const register = vi.fn(async () => registration());
    expect(await enablePush(deps({ requestPermission: async () => 'denied', registerWorker: register }))).toEqual({ state: 'denied', notice: null });
    expect(register).not.toHaveBeenCalled();
  });

  it('원인 재현: 허용 창이 닫혀 default가 오면 안내 문구를 돌려주고 구독하지 않는다(예전에는 문구 없이 끝났다)', async () => {
    const save = vi.fn(async () => undefined);
    const d = deps({ requestPermission: async () => 'default', saveSubscription: save });
    const outcome = await enablePush(d);
    expect(outcome).toEqual({ state: 'not_subscribed', notice: PUSH_NOTICE.permission_dismissed });
    expect(outcome.notice).toContain('허용');
    expect(save).not.toHaveBeenCalled();
    expect(d.warns).toEqual([['permission_dismissed', 'Error']]);
  });

  it('권한 요청이 던지거나 끝내 답이 없어도(타임아웃) 문구가 나온다', async () => {
    const thrown = await enablePush(deps({ requestPermission: async () => Promise.reject(new TypeError('x')) }));
    expect(thrown).toEqual({ state: 'not_subscribed', notice: PUSH_NOTICE.permission_dismissed });
    const hung = await enablePush(deps({ requestPermission: () => never() }));
    expect(hung).toEqual({ state: 'not_subscribed', notice: PUSH_NOTICE.permission_timeout });
  });

  it('구형 사파리처럼 권한 요청이 약속 대신 undefined를 돌려줘도 던지지 않고 안내한다', async () => {
    const outcome = await enablePush(deps({ requestPermission: (() => undefined) as unknown as PushDeps['requestPermission'] }));
    expect(outcome).toEqual({ state: 'not_subscribed', notice: PUSH_NOTICE.permission_dismissed });
  });

  it('서비스 워커 등록 실패·무응답은 각각 문구가 나온다', async () => {
    expect(await enablePush(deps({ registerWorker: async () => Promise.reject(new Error('sw')) }))).toEqual({
      state: 'not_subscribed',
      notice: PUSH_NOTICE.worker_failed,
    });
    expect(await enablePush(deps({ registerWorker: () => never() }))).toEqual({ state: 'not_subscribed', notice: PUSH_NOTICE.worker_timeout });
  });

  it('VAPID 공개 키: 서버 오류는 서버 문구(503), 네트워크 실패·무응답·잘못된 키는 각각 문구가 나오고 구독을 시도하지 않는다', async () => {
    const subscribe = vi.fn(async () => SUB);
    const reg = async (): Promise<PushRegistrationLike> => registration({ subscribe });
    const maintenance = apiError(503, '웹 푸시를 지금은 쓸 수 없어요.');
    expect(await enablePush(deps({ registerWorker: reg, fetchVapidKey: async () => Promise.reject(maintenance) }))).toEqual({
      state: 'not_subscribed',
      notice: '웹 푸시를 지금은 쓸 수 없어요.',
    });
    expect((await enablePush(deps({ registerWorker: reg, fetchVapidKey: async () => Promise.reject(new TypeError('fetch failed')) }))).notice).toBe(
      PUSH_NOTICE.vapid_unavailable,
    );
    expect((await enablePush(deps({ registerWorker: reg, fetchVapidKey: () => never() }))).notice).toBe(PUSH_NOTICE.server_timeout);
    expect((await enablePush(deps({ registerWorker: reg, fetchVapidKey: async () => '' }))).notice).toBe(PUSH_NOTICE.vapid_key_invalid);
    expect((await enablePush(deps({ registerWorker: reg, fetchVapidKey: async () => '%%%not-base64%%%' }))).notice).toBe(PUSH_NOTICE.vapid_key_invalid);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('pushManager.subscribe 실패: NotAllowedError는 구독 거부 문구, AbortError(푸시 서비스 오류)는 연결 실패 문구, 무응답은 시간 초과 문구', async () => {
    const notice = async (subscribe: PushRegistrationLike['pushManager']['subscribe']): Promise<string | null> =>
      (await enablePush(deps({ registerWorker: async () => registration({ subscribe }) }))).notice;
    const named = (name: string): Error => Object.assign(new Error(name), { name });
    expect(await notice(async () => Promise.reject(named('NotAllowedError')))).toBe(PUSH_NOTICE.subscribe_denied);
    expect(await notice(async () => Promise.reject(named('AbortError')))).toBe(PUSH_NOTICE.subscribe_failed);
    expect(await notice(() => never())).toBe(PUSH_NOTICE.subscribe_timeout);
  });

  it('서버 저장 실패: API 오류는 서버 문구, 그 밖의 실패·무응답은 저장 실패·시간 초과 문구', async () => {
    const server = apiError(500, '서버 오류');
    expect(await enablePush(deps({ saveSubscription: async () => Promise.reject(server) }))).toEqual({ state: 'not_subscribed', notice: '서버 오류' });
    expect((await enablePush(deps({ saveSubscription: async () => Promise.reject(new TypeError('x')) }))).notice).toBe(PUSH_NOTICE.server_save_failed);
    expect((await enablePush(deps({ saveSubscription: () => never() }))).notice).toBe(PUSH_NOTICE.server_timeout);
  });

  it('실패 안내 문구는 모두 비어 있지 않고, 구독 주소·키 값을 콘솔 경고로 남기지 않는다', async () => {
    for (const text of Object.values(PUSH_NOTICE)) expect(text.trim().length).toBeGreaterThan(10);
    const d = deps({ requestPermission: async () => 'default' });
    await enablePush(d);
    expect(JSON.stringify(d.warns)).not.toContain('push.example');
  });
});
