import type { RequestHandler } from 'express';
import type { RequestLogLocals } from '../../lib/firestore.js';
import { loadAccount } from '../../modules/account/load.js';
import { accountDisabled } from '../../modules/account/errors.js';
import { requestDb, sessionOf, type SessionLocals } from '../context.js';
import type { AppDeps } from '../deps.js';

/**
 * 세션의 uid로 계정을 한 번 읽어 res.locals.account에 둔다(계정이 아직 없으면 null).
 * status=disabled이면 403 ACCOUNT_DISABLED로 모든 API를 막는다. 요청 로그에는 계정 종류만 남긴다.
 */
export function loadAccountAndRejectDisabled(deps: Pick<AppDeps, 'db'>): RequestHandler {
  return (_req, res, next) => {
    const session = sessionOf(res);
    loadAccount(requestDb(res, deps.db), session.uid).then(
      (account) => {
        const locals = res.locals as SessionLocals & RequestLogLocals;
        locals.account = account;
        if (account) {
          locals.accountKind = account.kind;
          locals.logExtra = { ...locals.logExtra, uid: account.uid };
        }
        next(account?.status === 'disabled' ? accountDisabled() : undefined);
      },
      next,
    );
  };
}
