import { base64UrlToBytes } from './iosGuide.js';

// 알림 켜기 로직(DOM·fetch 없음). 브라우저·서버 접점은 `PushDeps`로 받아 시험이 가짜를 넣는다. 실제 연결은 `subscribe.ts`의 `browserPushDeps()`.

export type PushState = 'unsupported' | 'denied' | 'subscribed' | 'not_subscribed';

/** 브라우저 `NotificationPermission`과 같은 값(이 파일은 DOM 형식에 기대지 않는다). */
export type PermissionResult = 'granted' | 'denied' | 'default';

const UA_MAX = 512;

/** lib/api의 HTTP 오류(`status`·`messageKo`)를 모양으로 알아본다. lib/api는 DOM을 써서 이 파일은 가져오지 않는다. */
function apiMessage(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const { status, messageKo } = error as { status?: unknown; messageKo?: unknown };
  return typeof status === 'number' && typeof messageKo === 'string' && messageKo.length > 0 ? messageKo : null;
}

/** 알림 켜기 결과. `notice`가 있으면 화면에 그대로 보여 준다(성공이면 null). */
export interface PushOutcome {
  state: PushState;
  notice: string | null;
}

/** 실패 원인 코드(콘솔 경고와 시험용). 구독 값·주소는 담지 않는다. */
export type PushFailure =
  | 'permission_dismissed'
  | 'permission_timeout'
  | 'worker_failed'
  | 'worker_timeout'
  | 'vapid_unavailable'
  | 'vapid_key_invalid'
  | 'subscribe_denied'
  | 'subscribe_failed'
  | 'subscribe_timeout'
  | 'server_save_failed'
  | 'server_timeout';

export const PUSH_NOTICE: Record<PushFailure, string> = {
  permission_dismissed:
    '알림 허용 창에서 허용을 고르지 않아 알림을 켜지 못했어요. 「알림 켜기」를 다시 누르고 허용을 골라 주세요. 허용 창이 뜨지 않으면 브라우저 주소창의 자물쇠 아이콘에서 알림을 허용해 주세요.',
  permission_timeout: '알림 허용 창에 답이 없어 멈췄어요. 허용 창이 보이지 않으면 브라우저 주소창의 자물쇠 아이콘에서 알림을 허용한 뒤 다시 눌러 주세요.',
  worker_failed: '알림을 받는 데 필요한 서비스 워커를 등록하지 못했어요. 페이지를 새로 고친 뒤 다시 시도해 주세요.',
  worker_timeout: '알림 준비가 오래 걸려 멈췄어요. 페이지를 새로 고친 뒤 다시 시도해 주세요.',
  vapid_unavailable: '서버에서 알림 키를 받지 못했어요. 잠시 뒤 다시 시도해 주세요.',
  vapid_key_invalid: '서버가 준 알림 키 형식이 올바르지 않아 알림을 켜지 못했어요.',
  subscribe_denied: '브라우저가 알림 구독을 허용하지 않았어요. 브라우저 설정에서 이 사이트의 알림을 허용했는지 확인해 주세요.',
  subscribe_failed: '브라우저의 알림 서비스에 연결하지 못했어요. 네트워크를 확인하고 잠시 뒤 다시 시도해 주세요.',
  subscribe_timeout: '브라우저의 알림 서비스 응답이 없어 멈췄어요. 네트워크를 확인하고 다시 시도해 주세요.',
  server_save_failed: '알림 구독을 서버에 저장하지 못했어요. 잠시 뒤 다시 시도해 주세요.',
  server_timeout: '서버 응답이 없어 알림을 켜지 못했어요. 잠시 뒤 다시 시도해 주세요.',
};

/** 단계별 대기 상한(ms). 허용 창은 사람이 답하는 시간이라 길게, 나머지는 짧게 둔다([제안치]). */
export interface PushTimeouts {
  permission: number;
  step: number;
}

export const PUSH_TIMEOUTS: PushTimeouts = { permission: 60_000, step: 20_000 };

/** 푸시 구독 객체 중 이 모듈이 쓰는 부분(브라우저 `PushSubscription`과 같은 모양). */
export interface PushSubscriptionLike {
  endpoint: string;
  toJSON(): { keys?: { p256dh?: string; auth?: string } };
}

export interface PushRegistrationLike {
  pushManager: {
    getSubscription(): Promise<PushSubscriptionLike | null>;
    subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<PushSubscriptionLike>;
  };
}

/** 브라우저·서버 접점. 시험은 가짜를 넣고, 화면은 `browserPushDeps()`를 쓴다. */
export interface PushDeps {
  supported: boolean;
  requestPermission(): Promise<PermissionResult>;
  /** 서비스 워커 등록 + 활성화 대기. */
  registerWorker(): Promise<PushRegistrationLike>;
  fetchVapidKey(): Promise<string>;
  saveSubscription(body: { endpoint: string; keys: { p256dh: string; auth: string }; ua: string }): Promise<void>;
  userAgent: string;
  timeouts?: PushTimeouts;
  /** 원인 코드와 오류 이름만 남긴다(구독 값·주소 없음). */
  warn?(failure: PushFailure, errorName: string): void;
}

class StepTimeout extends Error {
  constructor() {
    super('step timeout');
    this.name = 'StepTimeout';
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new StepTimeout()), ms);
    Promise.resolve(work).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * 알림 켜기(버튼 누름 안에서만 부른다: 아이폰은 사용자 동작 없이 권한을 물을 수 없다).
 * 권한 요청 → 서비스 워커 등록 → 서버의 VAPID 공개 키로 구독 → API-29로 저장. 구독 값은 화면·로그에 쓰지 않는다.
 * 어느 단계가 실패하거나(거부·허용 창 닫힘·구독 실패·서버 오류) 제한 시간을 넘기면 던지지 않고 `notice`에 안내 문구를 담아 돌려준다.
 */
export async function enablePushWith(deps: PushDeps): Promise<PushOutcome> {
  const timeouts = deps.timeouts ?? PUSH_TIMEOUTS;
  if (!deps.supported) return { state: 'unsupported', notice: null };
  const fail = (failure: PushFailure, error: unknown, state: PushState = 'not_subscribed'): PushOutcome => {
    deps.warn?.(failure, errorName(error));
    return { state, notice: PUSH_NOTICE[failure] };
  };

  let permission: PermissionResult;
  try {
    permission = await withTimeout(deps.requestPermission(), timeouts.permission);
  } catch (error) {
    return fail(error instanceof StepTimeout ? 'permission_timeout' : 'permission_dismissed', error);
  }
  if (permission === 'denied') return { state: 'denied', notice: null };
  if (permission !== 'granted') return fail('permission_dismissed', new Error('default'));

  let reg: PushRegistrationLike;
  try {
    reg = await withTimeout(deps.registerWorker(), timeouts.step);
  } catch (error) {
    return fail(error instanceof StepTimeout ? 'worker_timeout' : 'worker_failed', error);
  }

  let publicKey: string;
  try {
    publicKey = await withTimeout(deps.fetchVapidKey(), timeouts.step);
  } catch (error) {
    const message = apiMessage(error);
    return message !== null
      ? { state: 'not_subscribed', notice: message }
      : fail(error instanceof StepTimeout ? 'server_timeout' : 'vapid_unavailable', error);
  }
  let keyBytes: Uint8Array<ArrayBuffer>;
  try {
    keyBytes = base64UrlToBytes(publicKey);
    if (keyBytes.length === 0) throw new Error('empty key');
  } catch (error) {
    return fail('vapid_key_invalid', error);
  }

  let subscription: PushSubscriptionLike;
  try {
    subscription = await withTimeout(
      (async () => (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes })))(),
      timeouts.step,
    );
  } catch (error) {
    if (error instanceof StepTimeout) return fail('subscribe_timeout', error);
    return fail(errorName(error) === 'NotAllowedError' ? 'subscribe_denied' : 'subscribe_failed', error);
  }

  const json = subscription.toJSON();
  try {
    await withTimeout(
      deps.saveSubscription({
        endpoint: subscription.endpoint,
        keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
        ua: deps.userAgent.slice(0, UA_MAX),
      }),
      timeouts.step,
    );
  } catch (error) {
    const message = apiMessage(error);
    return message !== null
      ? { state: 'not_subscribed', notice: message }
      : fail(error instanceof StepTimeout ? 'server_timeout' : 'server_save_failed', error);
  }
  return { state: 'subscribed', notice: null };
}

