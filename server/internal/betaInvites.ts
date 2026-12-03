import type { Request, Response } from 'express';
import { requestDb } from '../api/context.js';
import type { AppDeps } from '../api/deps.js';
import { createBetaInvite } from '../modules/account/invites.js';
import { parseEmailBody } from './emailBody.js';

/** API-50 POST /internal/beta-invites {email} → 201. 이메일은 소문자로 정규화해 beta_invites/{email_lower}에 1건 쓴다. 이미 있으면 409. */
export function betaInvitesHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const emailLower = parseEmailBody(req.body);
    await createBetaInvite(requestDb(res, deps.db), deps.clock, emailLower);
    res.status(201).json({});
  };
}
