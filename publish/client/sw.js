/* 원콜 V2 서비스 워커(S5-1): 웹 푸시 수신과 알림 누름만 맡는다. 캐시·오프라인은 하지 않는다.
 * 푸시 본문은 서버(`deliveries/run`)가 보내는 {date, url:'/lecture/YYYY-MM-DD'}뿐이고 비밀값이 없다. */
'use strict';

const LECTURE_PATH = /^\/lecture\/\d{4}-\d{2}-\d{2}$/;

function readPayload(event) {
  try {
    const data = event.data ? event.data.json() : null;
    if (data && typeof data.date === 'string' && typeof data.url === 'string' && LECTURE_PATH.test(data.url)) {
      return { date: data.date, url: data.url };
    }
  } catch {
    // 본문이 JSON이 아니면 홈으로 보낸다.
  }
  return { date: '', url: '/' };
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  const payload = readPayload(event);
  event.waitUntil(
    self.registration.showNotification('오늘의 강의가 준비됐어요', {
      body: payload.date ? `${payload.date} 강의를 들어 보세요.` : '원콜을 열어 확인해 주세요.',
      tag: payload.date ? `lecture-${payload.date}` : 'onecall',
      data: { url: payload.url },
      lang: 'ko',
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = event.notification.data && event.notification.data.url;
  // 같은 출처의 강의 경로만 연다(다른 주소로 보내지 않는다).
  const path = typeof raw === 'string' && LECTURE_PATH.test(raw) ? raw : '/';
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const client of windows) {
        if (client.url === target && 'focus' in client) return client.focus();
      }
      return self.clients.openWindow(target);
    }),
  );
});
