import { Router } from 'express';
import { z } from 'zod';
import type { CoachChatResponse, CoachPlanResponse, CoachState } from '../../shared/types/api.js';
import { isUlid } from '../lib/ulid.js';
import { approvePlanChange } from '../modules/plan/approve.js';
import { handleCoachChat, MAX_COACH_TEXT_CHARS } from '../modules/plan/coachChat.js';
import { changeNotFound, coachUnavailable, memoryNotFound } from '../modules/plan/errors.js';
import { planViewOf } from '../modules/plan/live.js';
import { deleteMemory } from '../modules/plan/memory.js';
import { rejectPlanChange } from '../modules/plan/reject.js';
import { revertPlanChangeOnServer } from '../modules/plan/revert.js';
import { readCoachState } from '../modules/plan/state.js';
import { accountOf, requestDb } from './context.js';
import type { AppDeps } from './deps.js';
import { validationFailed, wrap } from './errors.js';

const ChatBody = z
  .object({
    coach_session_id: z.string().refine(isUlid).optional(),
    text: z.string().trim().min(1).max(MAX_COACH_TEXT_CHARS),
  })
  .strict();
const EmptyBody = z.object({}).strict();

/**
 * 코치 API(S5b-1, API-31~36). 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다. uid는 세션에서만 얻는다.
 * 쓰기는 모두 PlanModule(`server/modules/plan/*`)이 하고, 이 라우터는 검증·응답만 한다. Progress 쓰기 0.
 *  - API-31 `POST /coach/chat` `{coach_session_id?, text}` → `200 {coach_session_id, reply, card?}`: 429 `CAP_COACH`, 503.
 *  - API-32 `POST /coach/changes/:changeId/approve` `{}` → `200 {plan}`: 404, 409(`INVALID_TRANSITION`·`EXPIRED`·`STALE`).
 *  - API-33 `POST /coach/changes/:changeId/reject` `{}` → 204: 404, 409.
 *  - API-34 `POST /coach/changes/:changeId/revert` `{}` → `200 {plan}`: 404, 409.
 *  - API-35 `DELETE /coach/memory/:id` → 204: 404.
 *  - API-36 `GET /coach/state` → `CoachState`. 쓰기 0.
 */
export function createCoachRouter(deps: Pick<AppDeps, 'db' | 'clock' | 'coach' | 'sink'>): Router {
  const router = Router();

  router.post(
    '/coach/chat',
    wrap(async (req, res) => {
      const body = ChatBody.safeParse(req.body);
      if (!body.success) throw validationFailed();
      if (deps.coach === undefined) throw coachUnavailable();
      const result = await handleCoachChat(
        { db: requestDb(res, deps.db), clock: deps.clock, llm: deps.coach.llm, ...(deps.sink ? { sink: deps.sink } : {}) },
        accountOf(res),
        { text: body.data.text, ...(body.data.coach_session_id !== undefined ? { coach_session_id: body.data.coach_session_id } : {}) },
      );
      res.status(200).json(result satisfies CoachChatResponse);
    }),
  );

  router.post(
    '/coach/changes/:changeId/approve',
    wrap(async (req, res) => {
      const id = String(req.params.changeId);
      if (!EmptyBody.safeParse(req.body ?? {}).success) throw validationFailed();
      if (!isUlid(id)) throw changeNotFound();
      const out = await approvePlanChange({ db: requestDb(res, deps.db), clock: deps.clock }, accountOf(res).uid, id, { viaQuickReply: false });
      res.status(200).json({ plan: planViewOf(out.plan, out.progress) } satisfies CoachPlanResponse);
    }),
  );

  router.post(
    '/coach/changes/:changeId/reject',
    wrap(async (req, res) => {
      const id = String(req.params.changeId);
      if (!EmptyBody.safeParse(req.body ?? {}).success) throw validationFailed();
      if (!isUlid(id)) throw changeNotFound();
      await rejectPlanChange({ db: requestDb(res, deps.db), clock: deps.clock }, accountOf(res).uid, id);
      res.status(204).end();
    }),
  );

  router.post(
    '/coach/changes/:changeId/revert',
    wrap(async (req, res) => {
      const id = String(req.params.changeId);
      if (!EmptyBody.safeParse(req.body ?? {}).success) throw validationFailed();
      if (!isUlid(id)) throw changeNotFound();
      const out = await revertPlanChangeOnServer({ db: requestDb(res, deps.db), clock: deps.clock }, accountOf(res).uid, id);
      res.status(200).json({ plan: planViewOf(out.plan, out.progress) } satisfies CoachPlanResponse);
    }),
  );

  router.delete(
    '/coach/memory/:id',
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!isUlid(id)) throw memoryNotFound();
      await deleteMemory(requestDb(res, deps.db), accountOf(res).uid, id);
      res.status(204).end();
    }),
  );

  router.get(
    '/coach/state',
    wrap(async (_req, res) => {
      const state = await readCoachState(requestDb(res, deps.db), deps.clock, accountOf(res));
      res.status(200).json(state satisfies CoachState);
    }),
  );
  return router;
}
