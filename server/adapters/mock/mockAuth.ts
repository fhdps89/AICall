import { createHash } from 'node:crypto';
import type { Clock } from '../clock.js';
import { AuthVerificationError, type AuthAdapter, type VerifiedIdentity } from '../auth.js';

const ID_PREFIX = 'MOCK_ID.';
const SESSION_PREFIX = 'MOCK_SESSION.';

interface IdPayload {
  uid: string;
  email: string;
  email_verified: boolean;
  /** 마지막 로그인 시각(epoch 초, Firebase ID 토큰의 auth_time과 같은 단위). */
  auth_time: number;
}

interface SessionPayload extends IdPayload {
  /** 만료 시각(epoch ms). 주입된 Clock 기준이라 결정론적이다. */
  exp: number;
}

function encode(payload: object): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decode(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 아래에서 검증 실패로 처리한다.
  }
  throw new AuthVerificationError();
}

function toIdentity(payload: Record<string, unknown>): IdPayload {
  const { uid, email, email_verified: verified, auth_time: authTime } = payload;
  if (typeof uid !== 'string' || typeof email !== 'string' || uid.length === 0 || email.length === 0) {
    throw new AuthVerificationError();
  }
  return { uid, email, email_verified: verified === true, auth_time: typeof authTime === 'number' ? authTime : 0 };
}

/**
 * 결정론적 모의 인증. 네트워크도 난수도 없다.
 * - ID 토큰: `issueIdToken()`이 만든 `MOCK_ID.<payload>` 문자열만 통과한다.
 * - 세션 쿠키: `createSessionCookie()`가 `MOCK_SESSION.<payload>`를 만들고, 만료는 Clock으로 판정한다.
 * - `revokeSessions(uid)` 뒤에는 `checkRevoked=true` 검증이 실패한다.
 */
export class MockAuth implements AuthAdapter {
  private readonly revoked = new Set<string>();
  private readonly users = new Map<string, string>();

  constructor(private readonly clock: Clock) {}

  /** 테스트가 "로그인한 클라이언트가 가진 ID 토큰"으로 쓴다. 기본은 인증된 이메일, 로그인 시각은 지금(Clock). */
  issueIdToken(identity: { uid: string; email: string; email_verified?: boolean; auth_time?: number }): string {
    const payload: IdPayload = {
      uid: identity.uid,
      email: identity.email,
      email_verified: identity.email_verified ?? true,
      auth_time: identity.auth_time ?? Math.floor(this.clock.now().getTime() / 1000),
    };
    return `${ID_PREFIX}${encode(payload)}`;
  }

  /** ID 토큰 없이 곧바로 세션 쿠키 값을 만든다(테스트 하네스용). */
  issueSessionCookie(identity: { uid: string; email: string }, expiresInMs: number): string {
    return this.sessionValue(toIdentity({ ...identity, email_verified: true, auth_time: Math.floor(this.clock.now().getTime() / 1000) }), expiresInMs);
  }

  revokeSessions(uid: string): void {
    this.revoked.add(uid);
  }

  async verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
    if (!idToken.startsWith(ID_PREFIX)) {
      throw new AuthVerificationError();
    }
    return toIdentity(decode(idToken.slice(ID_PREFIX.length)));
  }

  async createSessionCookie(idToken: string, expiresInMs: number): Promise<string> {
    const identity = await this.verifyIdToken(idToken);
    return this.sessionValue(
      { uid: identity.uid, email: identity.email, email_verified: identity.email_verified === true, auth_time: identity.auth_time ?? 0 },
      expiresInMs,
    );
  }

  async verifySessionCookie(cookie: string, checkRevoked: boolean): Promise<VerifiedIdentity> {
    if (!cookie.startsWith(SESSION_PREFIX)) {
      throw new AuthVerificationError();
    }
    const payload = decode(cookie.slice(SESSION_PREFIX.length));
    const identity = toIdentity(payload);
    if (typeof payload.exp !== 'number' || payload.exp <= this.clock.now().getTime()) {
      throw new AuthVerificationError();
    }
    if (checkRevoked && this.revoked.has(identity.uid)) {
      throw new AuthVerificationError();
    }
    // 세션 쿠키 검증 결과에는 ID 토큰 전용 auth_time을 싣지 않는다(실제 Firebase 세션 쿠키 클레임과 맞춘다).
    return { uid: identity.uid, email: identity.email, email_verified: identity.email_verified };
  }

  /** 이메일에서 uid를 결정론적으로 유도한다(Firebase 없이). 같은 이메일은 항상 같은 uid. */
  async getOrCreateUserByEmail(emailLower: string): Promise<{ uid: string }> {
    const existing = this.users.get(emailLower);
    if (existing) {
      return { uid: existing };
    }
    const uid = `mock-${createHash('sha256').update(emailLower).digest('hex').slice(0, 20)}`;
    this.users.set(emailLower, uid);
    return { uid };
  }

  private sessionValue(identity: IdPayload, expiresInMs: number): string {
    const payload: SessionPayload = { ...identity, exp: this.clock.now().getTime() + expiresInMs };
    return `${SESSION_PREFIX}${encode(payload)}`;
  }
}
