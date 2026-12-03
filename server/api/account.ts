import { Router } from 'express';
import { z } from 'zod';
import { CONSENT_VERSION } from '../config/consent.js';
import { CurriculumIdSchema } from '../lib/schema/index.js';
import { recordConsent, withdrawConsent } from '../modules/account/consent.js';
import { switchCurriculum } from '../modules/account/curriculum.js';
import { normalizeEmail } from '../modules/account/email.js';
import { alreadyExists } from '../modules/account/errors.js';
import { createAccountWithDefaults } from '../modules/account/signup.js';
import { toAccountView } from '../modules/account/view.js';
import type { CreateAccountResponse } from '../../shared/types/api.js';
import { accountOf, requestDb, sessionOf, type SessionLocals } from './context.js';
import type { AppDeps } from './deps.js';
import { unauthorized, validationFailed, wrap } from './errors.js';

const CreateAccountBody = z.object({ curriculum: CurriculumIdSchema }).strict();
const ConsentBody = z.object({ consent_version: z.string() }).strict();
const SwitchBody = z.object({ curriculum: CurriculumIdSchema }).strict();

/**
 * API-02~05. 세션·CSRF·disabled 검사(createAuthChain) 뒤에 /api 아래로 마운트한다.
 * uid·이메일은 세션에서만 얻고 본문·경로로 받지 않는다.
 */
export function createAccountRouter(deps: Pick<AppDeps, 'db' | 'clock'>): Router {
  const router = Router();

  // API-02: 계정 + Progress 2 + Plan 2 (쓰기 5건)
  router.post(
    '/account',
    wrap(async (req, res) => {
      const body = CreateAccountBody.safeParse(req.body);
      if (!body.success) {
        throw validationFailed();
      }
      if ((res.locals as SessionLocals).account) {
        throw alreadyExists();
      }
      const session = sessionOf(res);
      const emailLower = normalizeEmail(session.email);
      if (emailLower === null) {
        throw unauthorized();
      }
      const account = await createAccountWithDefaults(requestDb(res, deps.db), deps.clock, {
        uid: session.uid,
        emailLower,
        kind: 'real',
        curriculum: body.data.curriculum,
      });
      res.locals.accountKind = account.kind;
      res.status(201).json({ account: toAccountView(account) } satisfies CreateAccountResponse);
    }),
  );

  // API-03: 동의 기록 (쓰기 1건). 현재 문구 판이 아니면 400.
  router.post(
    '/account/consent',
    wrap(async (req, res) => {
      const body = ConsentBody.safeParse(req.body);
      if (!body.success || body.data.consent_version !== CONSENT_VERSION) {
        throw validationFailed('동의 문구 판이 맞지 않습니다. 화면을 새로고침해 주세요.');
      }
      const account = accountOf(res);
      await recordConsent(requestDb(res, deps.db), deps.clock, account.uid);
      res.status(204).end();
    }),
  );

  // API-04: 동의 철회 (쓰기 1건)
  router.post(
    '/account/consent/withdraw',
    wrap(async (_req, res) => {
      const account = accountOf(res);
      await withdrawConsent(requestDb(res, deps.db), account.uid);
      res.status(204).end();
    }),
  );

  // API-05: 활성 목록 전환 (쓰기 1건)
  router.post(
    '/account/curriculum',
    wrap(async (req, res) => {
      const body = SwitchBody.safeParse(req.body);
      if (!body.success) {
        throw validationFailed();
      }
      const account = accountOf(res);
      await switchCurriculum(requestDb(res, deps.db), deps.clock, account, body.data.curriculum);
      res.status(204).end();
    }),
  );

  return router;
}
