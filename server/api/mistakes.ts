import { Router } from 'express';
import { z } from 'zod';
import type { AskedPhrasesResponse, MistakeResponse, MistakesResponse } from '../../shared/types/api.js';
import { MistakeStatusSchema } from '../lib/schema/index.js';
import { isUlid } from '../lib/ulid.js';
import { dismissMistake, editMistake, exportMistakes, listAskedPhrases, listMistakes } from '../modules/review/mistakeApi.js';
import { requestDb, sessionOf } from './context.js';
import type { AppDeps } from './deps.js';
import { notFound, validationFailed, wrap } from './errors.js';

export const NATURAL_PHRASE_MAX = 300;
export const REASON_KO_MAX = 500;

const EditBody = z
  .object({
    natural_phrase: z.string().trim().min(1).max(NATURAL_PHRASE_MAX).optional(),
    reason_ko: z.string().trim().max(REASON_KO_MAX).optional(),
  })
  .strict()
  .refine((body) => body.natural_phrase !== undefined || body.reason_ko !== undefined, 'nothing to edit');
const EmptyBody = z.object({}).strict();
const StatusQuery = z.object({ status: MistakeStatusSchema.optional() }).strict();

const mistakeNotFound = () => notFound('실수를 찾을 수 없습니다.');

/**
 * 실수 API(S3-2). 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다. uid는 세션에서만 얻는다.
 *  - API-16 `GET /mistakes?status=` → `{mistakes}`. 쓰기 0.
 *  - API-17 `PATCH /mistakes/:id` `{natural_phrase?, reason_ko?}` → `200 {mistake}`: 400, 404. 쓰기 1.
 *  - API-18 `POST /mistakes/:id/dismiss` `{}` → 204: 404, 409. 쓰기 1.
 *  - API-19 `GET /mistakes/export` → 표준 JSON. 쓰기 0.
 *  - API-20 `GET /asked-phrases` → `{asked_phrases}`. 쓰기 0.
 */
export function createMistakesRouter(deps: Pick<AppDeps, 'db' | 'clock'>): Router {
  const router = Router();

  router.get(
    '/mistakes',
    wrap(async (req, res) => {
      const query = StatusQuery.safeParse(req.query);
      if (!query.success) throw validationFailed();
      const mistakes = await listMistakes(requestDb(res, deps.db), sessionOf(res).uid, query.data.status);
      res.status(200).json({ mistakes } satisfies MistakesResponse);
    }),
  );

  // `/mistakes/export`는 `/mistakes/:id`보다 먼저 둔다(GET에는 :id 경로가 없지만 순서를 분명히 한다).
  router.get(
    '/mistakes/export',
    wrap(async (_req, res) => {
      const body = await exportMistakes(requestDb(res, deps.db), sessionOf(res).uid, deps.clock.now());
      res.status(200).set('Content-Disposition', 'attachment; filename="onecall-mistakes.json"').json(body);
    }),
  );

  router.patch(
    '/mistakes/:id',
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const body = EditBody.safeParse(req.body);
      if (!body.success) throw validationFailed();
      if (!isUlid(id)) throw mistakeNotFound();
      const edit = {
        ...(body.data.natural_phrase !== undefined ? { natural_phrase: body.data.natural_phrase } : {}),
        ...(body.data.reason_ko !== undefined ? { reason_ko: body.data.reason_ko } : {}),
      };
      const mistake = await editMistake(requestDb(res, deps.db), deps.clock, sessionOf(res).uid, id, edit);
      if (mistake === null) throw mistakeNotFound();
      res.status(200).json({ mistake } satisfies MistakeResponse);
    }),
  );

  router.post(
    '/mistakes/:id/dismiss',
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!EmptyBody.safeParse(req.body ?? {}).success) throw validationFailed();
      if (!isUlid(id)) throw mistakeNotFound();
      const ok = await dismissMistake(requestDb(res, deps.db), deps.clock, sessionOf(res).uid, id);
      if (!ok) throw mistakeNotFound();
      res.status(204).end();
    }),
  );

  router.get(
    '/asked-phrases',
    wrap(async (_req, res) => {
      const asked_phrases = await listAskedPhrases(requestDb(res, deps.db), sessionOf(res).uid);
      res.status(200).json({ asked_phrases } satisfies AskedPhrasesResponse);
    }),
  );
  return router;
}
