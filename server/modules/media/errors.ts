import type { AccountKind, OpsAlertCode } from '../../../shared/types/common.js';
import { DriveStoreError } from '../../adapters/drive/types.js';

/** 미디어 모듈이 던지는 업무 오류. API 계층(S3-1·S4-3)이 `code`로 HTTP 상태를 정한다(재생 프록시는 `503 DRIVE_UNAVAILABLE`). */
export type MediaErrorCode = 'DRIVE_AUTH_FAILED' | 'DRIVE_UNAVAILABLE' | 'VALIDATION_FAILED';

export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    readonly detail: string,
  ) {
    super(code);
    this.name = 'MediaError';
  }
}

/** 운영 경보 한 건을 올리는 함수. 모듈이 `server/internal`을 직접 import하지 않도록 호출 쪽이 `raiseOpsAlert`를 묶어 넣는다. */
export type RaiseAlert = (code: OpsAlertCode, accountKind: AccountKind, detail: string) => Promise<{ created: boolean }>;

export function isAuthFailure(error: unknown): boolean {
  return error instanceof DriveStoreError && error.code === 'auth_failed';
}

export function isRateLimitDeferral(error: unknown): boolean {
  return error instanceof DriveStoreError && error.code === 'rate_limited_budget_exceeded';
}

export function isNotFound(error: unknown): boolean {
  return error instanceof DriveStoreError && (error.code === 'not_found' || error.status === 404);
}

/**
 * MediaAudit.error·로그에 남기는 오류 코드. 오류 메시지(경로·토큰이 섞일 수 있음)는 쓰지 않고 종류와 상태 코드만 쓴다.
 */
export function errorCode(error: unknown): string {
  if (error instanceof DriveStoreError) {
    return error.status === null ? `drive_${error.code}` : `drive_${error.code}_${error.status}`;
  }
  return 'unknown_error';
}
