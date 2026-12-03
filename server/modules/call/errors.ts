import type { ApiErrorCode } from '../../../shared/types/api.js';

export type CallErrorCode = Extract<ApiErrorCode, 'CAP_CALL_SEC' | 'MAINTENANCE' | 'CONSENT_REQUIRED'>;

const CALL_ERROR_STATUS: Record<CallErrorCode, number> = {
  CAP_CALL_SEC: 429,
  MAINTENANCE: 503,
  CONSENT_REQUIRED: 403,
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

export const callSecCapReached = (): CallError =>
  new CallError('CAP_CALL_SEC', '오늘 통화할 수 있는 시간이 1분도 남지 않았어요. 내일 다시 걸어 주세요.');
export const maintenanceMode = (): CallError => new CallError('MAINTENANCE', '지금은 점검 중이에요. 잠시 뒤 다시 걸어 주세요.');
export const callEngineUnavailable = (): CallError => new CallError('MAINTENANCE', '통화 연결을 준비하지 못했어요. 잠시 뒤 다시 걸어 주세요.');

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
