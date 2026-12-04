import type { ApiErrorCode } from '../../../shared/types/api.js';
import { capMessageKo } from '../caps/errors.js';

export type CallErrorCode = Extract<
  ApiErrorCode,
  'CAP_CALL_SEC' | 'CAP_CALL_STARTS' | 'MAINTENANCE' | 'CONSENT_REQUIRED' | 'NOT_FOUND' | 'CHUNK_TOO_LARGE' | 'VALIDATION_FAILED' | 'DRIVE_UNAVAILABLE'
>;

const CALL_ERROR_STATUS: Record<CallErrorCode, number> = {
  CAP_CALL_SEC: 429,
  CAP_CALL_STARTS: 429,
  MAINTENANCE: 503,
  CONSENT_REQUIRED: 403,
  NOT_FOUND: 404,
  CHUNK_TOO_LARGE: 413,
  VALIDATION_FAILED: 400,
  DRIVE_UNAVAILABLE: 503,
};

/** 통화 API 오류. 오류 처리기가 `httpStatus`와 `{error, message_ko}`로 응답한다. */
export class CallError extends Error {
  readonly httpStatus: number;
  constructor(
    readonly code: CallErrorCode,
    readonly messageKo: string,
  ) {
    super(code);
    this.name = 'CallError';
    this.httpStatus = CALL_ERROR_STATUS[code];
  }
}

export const callSecCapReached = (): CallError => new CallError('CAP_CALL_SEC', capMessageKo('CAP_CALL_SEC'));
/** 하루 통화 시작 8회([제안치])를 다 썼다(S5-3). */
export const callStartsCapReached = (): CallError => new CallError('CAP_CALL_STARTS', capMessageKo('CAP_CALL_STARTS'));
export const maintenanceMode = (): CallError => new CallError('MAINTENANCE', '지금은 점검 중이에요. 잠시 뒤 다시 걸어 주세요.');
export const callEngineUnavailable = (): CallError => new CallError('MAINTENANCE', '통화 연결을 준비하지 못했어요. 잠시 뒤 다시 걸어 주세요.');

export const callNotFound = (): CallError => new CallError('NOT_FOUND', '통화를 찾을 수 없어요.');
export const chunkTooLarge = (): CallError => new CallError('CHUNK_TOO_LARGE', '음성 조각이 너무 커요(1MB 이하만 올릴 수 있어요).');
export const chunkInvalid = (): CallError => new CallError('VALIDATION_FAILED', '음성 조각 형식이 올바르지 않아요.');
export const recordingUnavailable = (): CallError => new CallError('DRIVE_UNAVAILABLE', '녹음을 지금은 불러올 수 없어요. 잠시 뒤 다시 시도해 주세요.');

/** WS `init` 거절. 소켓을 이 코드로 닫는다(`CALL_WS_CLOSE`). */
export class CallStartError extends Error {
  constructor(
    readonly closeCode: number,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'CallStartError';
  }
}
