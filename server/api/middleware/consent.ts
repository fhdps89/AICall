import type { RequestHandler } from 'express';
import { assertConsent } from '../../modules/account/consent.js';
import { accountOf } from '../context.js';

/**
 * 통화 API(S2-2 이후)용 동의 검사 미들웨어. 세션·계정 로더 뒤에 둔다.
 * 동의가 없거나 철회했으면 403 CONSENT_REQUIRED.
 */
export const requireConsent: RequestHandler = (_req, res, next) => {
  try {
    assertConsent(accountOf(res));
    next();
  } catch (error) {
    next(error);
  }
};
