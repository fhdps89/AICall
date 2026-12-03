import { getApps } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { AuthVerificationError, type AuthAdapter, type VerifiedIdentity } from '../auth.js';

/** server/lib/firestore.ts initAdminFirestore가 만드는 Admin 앱 이름과 같아야 한다. */
export const ADMIN_APP_NAME = 'onecall-v2';

type AuthClient = Pick<Auth, 'verifyIdToken' | 'createSessionCookie' | 'verifySessionCookie' | 'getUserByEmail' | 'createUser'>;

function toIdentity(decoded: { uid: string; email?: string | undefined; email_verified?: boolean | undefined }): VerifiedIdentity {
  if (typeof decoded.email !== 'string' || decoded.email.length === 0) {
    throw new AuthVerificationError();
  }
  return {
    uid: decoded.uid,
    email: decoded.email,
    ...(decoded.email_verified !== undefined ? { email_verified: decoded.email_verified } : {}),
  };
}

/**
 * Firebase Admin Auth 구현. `getClient`는 처음 쓸 때 부른다(import 때 Firebase를 초기화하지 않는다).
 * 오류는 원인을 버리고 AuthVerificationError로 통일한다(토큰 조각이 로그에 새지 않게).
 */
export function createFirebaseAuth(getClient: () => AuthClient = defaultAuthClient): AuthAdapter {
  return {
    async verifyIdToken(idToken) {
      try {
        const decoded = await getClient().verifyIdToken(idToken);
        return { ...toIdentity(decoded), auth_time: decoded.auth_time };
      } catch {
        throw new AuthVerificationError();
      }
    },
    async createSessionCookie(idToken, expiresInMs) {
      try {
        return await getClient().createSessionCookie(idToken, { expiresIn: expiresInMs });
      } catch {
        throw new AuthVerificationError();
      }
    },
    async verifySessionCookie(cookie, checkRevoked) {
      try {
        return toIdentity(await getClient().verifySessionCookie(cookie, checkRevoked));
      } catch {
        throw new AuthVerificationError();
      }
    },
    async getOrCreateUserByEmail(emailLower) {
      const client = getClient();
      try {
        const existing = await client.getUserByEmail(emailLower);
        return { uid: existing.uid };
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'auth/user-not-found') {
          throw error;
        }
      }
      const created = await client.createUser({ email: emailLower, emailVerified: true });
      return { uid: created.uid };
    },
  };
}

export function defaultAuthClient(): AuthClient {
  const app = getApps().find((candidate) => candidate.name === ADMIN_APP_NAME);
  if (!app) {
    throw new Error('firebase admin app is not initialized');
  }
  return getAuth(app);
}
