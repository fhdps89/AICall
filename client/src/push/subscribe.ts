import { api } from '../lib/api';
import { base64UrlToBytes, iosPushGuide, type IosPushGuide } from './iosGuide';

/** 서비스 워커 경로(client/public/sw.js). 범위는 사이트 전체. */
export const SERVICE_WORKER_URL = '/sw.js';
const UA_MAX = 512;

export type PushState = 'unsupported' | 'denied' | 'subscribed' | 'not_subscribed';

/** 홈 화면 앱(standalone)으로 열렸는가. iOS 사파리는 `navigator.standalone`을 따로 쓴다. */
export function isStandalone(): boolean {
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return iosStandalone || window.matchMedia('(display-mode: standalone)').matches;
}

export function currentIosGuide(): IosPushGuide {
  return iosPushGuide({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, standalone: isStandalone() });
}

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration('/');
  return existing ?? navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: '/' });
}

export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const existing = await navigator.serviceWorker.getRegistration('/');
  const subscription = existing ? await existing.pushManager.getSubscription() : null;
  return subscription ? 'subscribed' : 'not_subscribed';
}

/**
 * 알림 켜기(버튼 누름 안에서만 부른다: 아이폰은 사용자 동작 없이 권한을 물을 수 없다).
 * 서비스 워커 등록 → 권한 요청 → 서버의 VAPID 공개 키로 구독 → API-29로 저장. 구독 값은 화면·로그에 쓰지 않는다.
 */
export async function enablePush(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'not_subscribed';
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const { public_key: publicKey } = await api<{ public_key: string }>('/api/push/vapid-public-key');
  const subscription =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) }));
  const json = subscription.toJSON();
  await api('/api/push/subscribe', {
    method: 'POST',
    body: {
      endpoint: subscription.endpoint,
      keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
      ua: navigator.userAgent.slice(0, UA_MAX),
    },
  });
  return 'subscribed';
}

/** 알림 끄기: 서버 구독을 먼저 지우고(API-30) 브라우저 구독을 푼다. */
export async function disablePush(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const reg = await navigator.serviceWorker.getRegistration('/');
  const subscription = reg ? await reg.pushManager.getSubscription() : null;
  if (subscription) {
    await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } });
    await subscription.unsubscribe();
  }
  return 'not_subscribed';
}
