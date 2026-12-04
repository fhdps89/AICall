import { Router } from 'express';
import { z } from 'zod';
import { CONSENT_VERSION } from '../config/consent.js';
import { CurriculumIdSchema } from '../lib/schema/index.js';
import { closeAccount } from '../modules/account/close.js';
import { recordConsent, withdrawConsent } from '../modules/account/consent.js';
import { switchCurriculum } from '../modules/account/curriculum.js';
import { normalizeEmail } from '../modules/account/email.js';
import { alreadyExists } from '../modules/account/errors.js';
import { createAccountWithDefaults } from '../modules/account/signup.js';
import { toAccountView } from '../modules/account/view.js';
import { deleteAllUserMedia } from '../modules/media/deleteAll.js';
import { createMediaDeps } from '../internal/jobs/mediaRun.js';
import type { CreateAccountResponse, DeleteAccountResponse } from '../../shared/types/api.js';
import { accountOf, requestDb, sessionOf, type SessionLocals } from './context.js';
import type { AppDeps } from './deps.js';
import { unauthorized, validationFailed, wrap } from './errors.js';

const CreateAccountBody = z.object({ curriculum: CurriculumIdSchema }).strict();
const ConsentBody = z.object({ consent_version: z.string() }).strict();
const SwitchBody = z.object({ curriculum: CurriculumIdSchema }).strict();
const DeleteBody = z.object({ confirm: z.literal(true) }).strict();

/** 계정 라우터 의존성. 계정 삭제(API-06)가 드라이브 파일을 지우므로 드라이브·차단 상태가 필요하다. */
export type AccountRouterDeps = Pick<AppDeps, 'db' | 'clock' | 'drive' | 'driveGuard' | 'sink' | 'driveRootFolderId'>;

/**
 * API-02~06. 세션·CSRF·disabled 검사(createAuthChain) 뒤에 /api 아래로 마운트한다.
 * uid·이메일은 세션에서만 얻고 본문·경로로 받지 않는다.
 */
export function createAccountRouter(deps: AccountRouterDeps): Router {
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

  // API-06: 계정 삭제. 잠금(쓰기 1건) → 그 사용자 드라이브 파일 전부 영구 삭제(파일마다 감사 1 + 메타 정리 1).
  // 잠금을 먼저 해서 드라이브가 실패해도(DRIVE_DELETE_FAILED 경보) 계정은 이미 닫혀 있다. 응답 전에 삭제를 끝낸다.
  router.post(
    '/account/delete',
    wrap(async (req, res) => {
      const body = DeleteBody.safeParse(req.body);
      if (!body.success) {
        throw validationFailed('계정 삭제를 확인해 주세요.');
      }
      const account = accountOf(res);
      const db = requestDb(res, deps.db);
      await closeAccount(db, account.uid);
      const result = await deleteAllUserMedia(createMediaDeps(deps, db), { uid: account.uid, accountKind: account.kind });
      res.status(202).json({
        status: 'disabled',
        files_deleted: result.deleted + result.alreadyGone,
        files_failed: result.failed,
      } satisfies DeleteAccountResponse);
    }),
  );

  return router;
}
