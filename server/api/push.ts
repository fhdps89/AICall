import { Router } from 'express';
import { z } from 'zod';
import { removeSubscription, saveSubscription } from '../modules/account/pushSubs.js';
import { accountOf, requestDb } from './context.js';
import type { AppDeps } from './deps.js';
import { ApiHttpError, validationFailed, wrap } from './errors.js';

/** 푸시 서비스 주소는 https만 받는다(브라우저 PushSubscription.endpoint). 길이 상한은 문서 크기·로그 보호용 제안치. */
const Endpoint = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'endpoint must be an https URL');
const KeyString = z.string().min(1).max(256).regex(/^[A-Za-z0-9_\-+/=]+$/);

const SubscribeBody = z
  .object({
    endpoint: Endpoint,
    keys: z.object({ p256dh: KeyString, auth: KeyString }).strict(),
    ua: z.string().max(512),
  })
  .strict();
const UnsubscribeBody = z.object({ endpoint: Endpoint }).strict();

/**
 * 웹 푸시 구독 API(S5-1). 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다. uid는 세션에서만 얻는다.
 *  - API-29 `POST /push/subscribe` `{endpoint, keys:{p256dh, auth}, ua}` → 204. 문서 키 sha256(endpoint), 재구독은 덮어쓰기(문서 1개). 형식이 틀리면 400.
 *  - API-30 `POST /push/unsubscribe` `{endpoint}` → 204. 그 구독 문서를 지운다(없어도 204). 해지 뒤에는 발송 대상이 아니다.
 *  - `GET /push/vapid-public-key` → `{public_key}`. 브라우저 구독(`applicationServerKey`)에 필요한 공개 키(비밀 아님).
 *    계약 표(API-29·30)에 공개 키 전달 경로가 없어 더한 읽기 전용 보조 경로다. 개인 키·연락처는 내려 주지 않는다. 푸시 미설정이면 503.
 * endpoint·키 값은 로그에 쓰지 않는다(요청 로그는 경로만 남긴다).
 */
export function createPushRouter(deps: Pick<AppDeps, 'db' | 'clock' | 'push'>): Router {
  const router = Router();

  router.get(
    '/push/vapid-public-key',
    wrap(async (_req, res) => {
      accountOf(res);
      if (!deps.push) throw new ApiHttpError(503, 'MAINTENANCE', '웹 푸시를 지금은 쓸 수 없어요.');
      res.status(200).set('Cache-Control', 'private, no-store').json({ public_key: deps.push.vapidPublicKey });
    }),
  );

  router.post(
    '/push/subscribe',
    wrap(async (req, res) => {
      const account = accountOf(res);
      const body = SubscribeBody.safeParse(req.body ?? {});
      if (!body.success) throw validationFailed();
      await saveSubscription(requestDb(res, deps.db), deps.clock, account.uid, {
        endpoint: body.data.endpoint,
        p256dh: body.data.keys.p256dh,
        auth: body.data.keys.auth,
        ua: body.data.ua,
      });
      res.status(204).end();
    }),
  );

  router.post(
    '/push/unsubscribe',
    wrap(async (req, res) => {
      const account = accountOf(res);
      const body = UnsubscribeBody.safeParse(req.body ?? {});
      if (!body.success) throw validationFailed();
      await removeSubscription(requestDb(res, deps.db), account.uid, body.data.endpoint);
      res.status(204).end();
    }),
  );

  return router;
}
