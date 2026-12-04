import webpush from 'web-push';
import type { PushPayload, PushSendOptions, PushSender, PushTarget } from '../pushSender.js';

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  /** `mailto:` 또는 `https:` 연락처. */
  subject: string;
}

/** web-push `sendNotification`과 같은 모양(시험이 네트워크 없이 바꿔 끼운다). */
export type SendNotificationFn = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: { vapidDetails: VapidConfig; TTL: number; urgency: 'high'; timeout: number },
) => Promise<{ statusCode: number }>;

/** 푸시 서비스 한 건 시간 초과(ms). 10분 점검 한 틱의 예산 안에 여러 구독을 돌 수 있게 짧게 둔다. */
export const WEB_PUSH_TIMEOUT_MS = 10_000;

function statusOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const value = (error as { statusCode: unknown }).statusCode;
    if (typeof value === 'number' && Number.isInteger(value)) return value;
  }
  return null;
}

/**
 * 표준 Web Push(VAPID) 어댑터. 키는 만들 때 한 번 받고 로그·오류 메시지에 쓰지 않는다.
 * 푸시 서비스가 HTTP 오류로 답하면(web-push가 `WebPushError`를 던진다) 그 상태를 그대로 돌려주고,
 * 상태가 없는 실패(네트워크·시간 초과)는 키·주소 없는 오류로 바꿔 던진다.
 */
export function createWebPushSender(vapid: VapidConfig, send: SendNotificationFn = webpush.sendNotification as unknown as SendNotificationFn): PushSender {
  const vapidDetails: VapidConfig = { publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: vapid.subject };
  return {
    async send(sub: PushTarget, payload: PushPayload, opts: PushSendOptions): Promise<{ status: number }> {
      try {
        const result = await send(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify({ date: payload.date, url: payload.url }),
          { vapidDetails, TTL: opts.ttlSec, urgency: opts.urgency, timeout: WEB_PUSH_TIMEOUT_MS },
        );
        return { status: result.statusCode };
      } catch (error) {
        const status = statusOf(error);
        if (status !== null) return { status };
        throw new Error('web push request failed');
      }
    },
  };
}
