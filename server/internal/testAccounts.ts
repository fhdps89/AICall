import type { Request, Response } from 'express';
import { requestDb } from '../api/context.js';
import type { AppDeps } from '../api/deps.js';
import { alreadyExists } from '../modules/account/errors.js';
import { betaInvitePath } from '../modules/account/paths.js';
import { createAccountWithDefaults } from '../modules/account/signup.js';
import type { RequestLogLocals } from '../lib/firestore.js';
import { parseEmailBody } from './emailBody.js';

/**
 * API-49 POST /internal/test-accounts {email} → 201 {uid}.
 * kind=test 계정을 만든다(계정 + Progress 2 + Plan 2, 쓰기 5건). 초대 명단·real 계정 상한 11을 거치지 않는다(ADR-005).
 * uid는 `auth.getOrCreateUserByEmail`이 정한다: 운영에서는 Firebase 사용자 uid라 같은 이메일의 Google 로그인이 이 계정으로 이어지고,
 * 테스트에서는 이메일에서 유도한 결정론적 값이라 Firebase 프로젝트가 필요 없다. 이미 있으면 409.
 * 초대 명단(beta_invites/{email_lower})에 있는 이메일이면 409: 초대받은 실제 사용자의 uid가 영구히 kind=test가 되어 초대·상한을 건너뛰는 일을 막는다.
 * test 계정에는 반드시 전용 테스트 구글 계정의 이메일을 쓴다(실제 사용자 이메일 금지, ADR-005).
 */
export function testAccountsHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const emailLower = parseEmailBody(req.body);
    const db = requestDb(res, deps.db);
    // Firebase 사용자를 만들기 전에 거른다(createAccountWithDefaults도 같은 검사를 트랜잭션 안에서 한 번 더 한다).
    if ((await db.get(betaInvitePath(emailLower))) !== null) {
      throw alreadyExists();
    }
    const { uid } = await deps.auth.getOrCreateUserByEmail(emailLower);
    await createAccountWithDefaults(db, deps.clock, {
      uid,
      emailLower,
      kind: 'test',
      curriculum: 'us_travel',
    });
    const locals = res.locals as RequestLogLocals;
    locals.accountKind = 'test';
    locals.logExtra = { uid };
    res.status(201).json({ uid });
  };
}
