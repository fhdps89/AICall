import type { KstDate } from '../../shared/types/common.js';

/**
 * §3.4 PushSender. 표준 Web Push(VAPID) 한 건 발송. FCM·앱 푸시·카카오 알림톡은 쓰지 않는다.
 * 돌려주는 값은 푸시 서비스의 HTTP 상태뿐이다(2xx 성공, 404·410 구독 소멸, 그 밖은 일시 실패로 본다).
 * 네트워크 오류·시간 초과는 던진다(호출 쪽이 일시 실패로 센다).
 */
export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 푸시 본문. 날짜와 강의 페이지 경로만 싣는다(비밀값·이메일·uid 없음). */
export interface PushPayload {
  date: KstDate;
  url: string;
}

export interface PushSendOptions {
  ttlSec: number;
  urgency: 'high';
}

export interface PushSender {
  send(sub: PushTarget, payload: PushPayload, opts: PushSendOptions): Promise<{ status: number }>;
}

/** 메시지 수명 6시간(07:00 발송이 13:00까지 살아 있다). */
export const PUSH_TTL_SEC = 6 * 60 * 60;
export const PUSH_URGENCY = 'high' as const;

/** 강의 페이지 경로 `/lecture/YYYY-MM-DD`(클라이언트 라우터와 같은 모양). */
export function lecturePushPayload(date: KstDate): PushPayload {
  return { date, url: `/lecture/${date}` };
}

export type PushOutcome = 'ok' | 'gone' | 'transient';

/** 상태 코드 분류: 2xx 성공, 404·410 소멸, 그 밖(429·5xx·4xx 기타)은 일시 실패. */
export function classifyPushStatus(status: number): PushOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 404 || status === 410) return 'gone';
  return 'transient';
}
