import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import type { ApiError, ApiErrorCode } from '../../shared/types/api.js';
import { log, type LogOptions } from '../logger.js';
import type { Clock } from '../adapters/clock.js';
import { InvalidTransitionError } from '../domain/stateMachines.js';
import { AccountError, type AccountErrorCode } from '../modules/account/errors.js';
import { CallError } from '../modules/call/errors.js';
import { CapExceededError } from '../modules/caps/errors.js';
import { CoachError } from '../modules/plan/errors.js';

/** §3.3 ApiError 형식으로 응답하게 하는 던질 수 있는 오류. */
export class ApiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    readonly messageKo: string,
  ) {
    super(code);
    this.name = 'ApiHttpError';
  }

  body(): ApiError {
    return { error: this.code, message_ko: this.messageKo };
  }
}

export const unauthorized = (messageKo = '로그인이 필요합니다.'): ApiHttpError =>
  new ApiHttpError(401, 'INVALID_TOKEN', messageKo);
export const validationFailed = (messageKo = '요청 형식이 올바르지 않습니다.'): ApiHttpError =>
  new ApiHttpError(400, 'VALIDATION_FAILED', messageKo);
export const notFound = (messageKo = '찾을 수 없습니다.'): ApiHttpError => new ApiHttpError(404, 'NOT_FOUND', messageKo);

const ACCOUNT_ERROR_STATUS: Record<AccountErrorCode, number> = {
  NOT_INVITED: 403,
  ACCOUNT_LIMIT: 403,
  ACCOUNT_DISABLED: 403,
  CONSENT_REQUIRED: 403,
  ALREADY_EXISTS: 409,
  VALIDATION_FAILED: 400,
  NOT_FOUND: 404,
};

/** Express 4는 async 핸들러의 거부를 잡지 못하므로 next로 넘긴다. */
export function wrap(handler: (req: Request, res: Response, next: NextFunction) => Promise<void> | void): RequestHandler {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => handler(req, res, next))
      .catch(next);
  };
}

/**
 * 마지막 오류 처리기. ApiHttpError·AccountError·CapExceededError·CallError·CoachError는 그 상태·본문으로, 상태 전이 거부는 409로, 본문 JSON 파싱 오류는 400으로, 나머지는 500으로 응답한다.
 * 500 로그에는 오류 종류만 남긴다(메시지에 경로·값이 섞일 수 있다).
 */
export function createErrorHandler(clock: Clock, sink?: LogOptions['sink']): ErrorRequestHandler {
  return (error: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof ApiHttpError) {
      res.status(error.status).json(error.body());
      return;
    }
    if (error instanceof AccountError) {
      res.status(ACCOUNT_ERROR_STATUS[error.code]).json({ error: error.code, message_ko: error.messageKo } satisfies ApiError);
      return;
    }
    if (error instanceof CapExceededError) {
      res.status(error.httpStatus).json({ error: error.code, message_ko: error.messageKo } satisfies ApiError);
      return;
    }
    if (error instanceof CoachError) {
      res.status(error.httpStatus).json({ error: error.code, message_ko: error.messageKo } satisfies ApiError);
      return;
    }
    if (error instanceof CallError) {
      res.status(error.httpStatus).json({ error: error.code, message_ko: error.messageKo } satisfies ApiError);
      return;
    }
    // §3.2: 허용되지 않은 상태 전이는 409 INVALID_TRANSITION.
    if (error instanceof InvalidTransitionError) {
      res.status(409).json({ error: 'INVALID_TRANSITION', message_ko: '지금 상태에서는 할 수 없는 요청입니다.' } satisfies ApiError);
      return;
    }
    const type = (error as { type?: unknown } | null)?.type;
    if (typeof type === 'string' && type.startsWith('entity.')) {
      res.status(400).json(validationFailed().body());
      return;
    }
    log(
      { stage: 'api_error', status: 'error', extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
      { clock, ...(sink ? { sink } : {}) },
    );
    res.status(500).json({ error: 'INTERNAL', message_ko: '서버 오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.' } satisfies ApiError);
  };
}
