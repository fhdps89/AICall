import { api } from '../lib/api';
import { enablePushWith, type PushDeps, type PushOutcome, type PushState } from './enablePush';
import { iosPushGuide, type IosPushGuide } from './iosGuide';

export type { PushOutcome, PushState } from './enablePush';

/** 서비스 워커 경로(client/public/sw.js). 범위는 사이트 전체. */
export const SERVICE_WORKER_URL = '/sw.js';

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

export function browserPushDeps(): PushDeps {
  return {
    supported: pushSupported(),
    requestPermission: () => Notification.requestPermission(),
    registerWorker: async () => {
      const reg = await registration();
      await navigator.serviceWorker.ready;
      return reg;
    },
    fetchVapidKey: async () => (await api<{ public_key: string }>('/api/push/vapid-public-key')).public_key,
    saveSubscription: (body) => api('/api/push/subscribe', { method: 'POST', body }),
    userAgent: navigator.userAgent,
    warn: (failure, name) => console.warn(`[push] ${failure} (${name})`),
  };
}

/** 알림 켜기(버튼 누름 안에서만 부른다: 아이폰은 사용자 동작 없이 권한을 물을 수 없다). 단계별 실패는 던지지 않고 `notice`로 돌려준다. */
export function enablePush(): Promise<PushOutcome> {
  return enablePushWith(browserPushDeps());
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
