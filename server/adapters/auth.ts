/**
 * 인증 어댑터(Firebase Auth 경계). Google 로그인 1종만 쓴다.
 * 구현은 firebaseAuth.ts(운영)와 mock/mockAuth.ts(테스트). 도메인·모듈 코드는 이 인터페이스만 안다.
 */
export interface VerifiedIdentity {
  uid: string;
  email: string;
  email_verified?: boolean;
  /** 사용자가 마지막으로 직접 로그인한 시각(epoch 초). ID 토큰 검증에서만 채워진다(최근 로그인 확인용). */
  auth_time?: number;
}

/** 토큰·쿠키 검증 실패. 원인 메시지(토큰 조각이 섞일 수 있음)는 담지 않는다. */
export class AuthVerificationError extends Error {
  readonly code = 'INVALID_TOKEN';
  constructor() {
    super('auth verification failed');
    this.name = 'AuthVerificationError';
  }
}

export interface AuthAdapter {
  /** 클라이언트가 보낸 Firebase ID 토큰 검증. 실패하면 AuthVerificationError. */
  verifyIdToken(idToken: string): Promise<VerifiedIdentity>;
  /** ID 토큰을 세션 쿠키 값으로 바꾼다. `expiresInMs`는 Firebase 한도(5분~14일) 안이어야 한다. */
  createSessionCookie(idToken: string, expiresInMs: number): Promise<string>;
  /** 세션 쿠키 검증. `checkRevoked`면 폐기 여부까지 본다. 만료·위조·폐기는 AuthVerificationError. */
  verifySessionCookie(cookie: string, checkRevoked: boolean): Promise<VerifiedIdentity>;
  /**
   * 이메일(소문자)에 해당하는 사용자 uid를 돌려주고 없으면 만든다(API-49 test 계정용).
   * 실제 구현은 Firebase 사용자를 만들어 두므로, 같은 이메일의 Google 로그인이 같은 uid로 이어진다.
   */
  getOrCreateUserByEmail(emailLower: string): Promise<{ uid: string }>;
}
