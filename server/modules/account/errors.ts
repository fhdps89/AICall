import type { ApiErrorCode } from '../../../shared/types/api.js';

/** 계정 모듈이 던지는 업무 오류. API 계층이 `code`로 HTTP 상태를 정한다. */
export type AccountErrorCode = Extract<
  ApiErrorCode,
  'NOT_INVITED' | 'ACCOUNT_LIMIT' | 'ACCOUNT_DISABLED' | 'ALREADY_EXISTS' | 'CONSENT_REQUIRED' | 'VALIDATION_FAILED' | 'NOT_FOUND'
>;

export class AccountError extends Error {
  constructor(
    readonly code: AccountErrorCode,
    readonly messageKo: string,
  ) {
    super(code);
    this.name = 'AccountError';
  }
}

export const notInvited = (): AccountError => new AccountError('NOT_INVITED', '초대된 계정이 아닙니다. 초대받은 구글 계정으로 로그인해 주세요.');
export const accountLimit = (): AccountError => new AccountError('ACCOUNT_LIMIT', '가입 가능 인원이 가득 찼습니다.');
export const accountDisabled = (): AccountError => new AccountError('ACCOUNT_DISABLED', '사용이 중지된 계정입니다.');
export const alreadyExists = (): AccountError => new AccountError('ALREADY_EXISTS', '이미 만들어져 있습니다.');
export const consentRequired = (): AccountError =>
  new AccountError('CONSENT_REQUIRED', '통화를 시작하려면 녹음 동의가 필요합니다. 설정에서 동의해 주세요.');
export const accountNotFound = (): AccountError => new AccountError('NOT_FOUND', '계정이 아직 없습니다. 가입을 먼저 진행해 주세요.');
