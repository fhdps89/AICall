import type { ApiErrorCode } from '../../../shared/types/api.js';

export type CoachErrorCode = Extract<ApiErrorCode, 'NOT_FOUND' | 'INVALID_TRANSITION' | 'STALE' | 'EXPIRED' | 'VALIDATION_FAILED' | 'MAINTENANCE'>;

const COACH_ERROR_STATUS: Record<CoachErrorCode, number> = {
  NOT_FOUND: 404,
  INVALID_TRANSITION: 409,
  STALE: 409,
  EXPIRED: 409,
  VALIDATION_FAILED: 400,
  MAINTENANCE: 503,
};

/** 코치 API 오류(S5b-1). 오류 처리기가 `httpStatus`와 `{error, message_ko}`로 응답한다. */
export class CoachError extends Error {
  readonly httpStatus: number;
  constructor(
    readonly code: CoachErrorCode,
    readonly messageKo: string,
  ) {
    super(code);
    this.name = 'CoachError';
    this.httpStatus = COACH_ERROR_STATUS[code];
  }
}

export const changeNotFound = (): CoachError => new CoachError('NOT_FOUND', '제안을 찾을 수 없어요.');
export const memoryNotFound = (): CoachError => new CoachError('NOT_FOUND', '기억 항목을 찾을 수 없어요.');
export const alreadyDecided = (): CoachError => new CoachError('INVALID_TRANSITION', '이미 처리된 제안이에요.');
export const coachUnavailable = (): CoachError => new CoachError('MAINTENANCE', '코치를 지금 쓸 수 없어요. 잠시 뒤 다시 시도해 주세요.');
