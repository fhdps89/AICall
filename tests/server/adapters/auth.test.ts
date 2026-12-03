import { describe, expect, it, vi } from 'vitest';
import { AuthVerificationError } from '../../../server/adapters/auth.js';
import { createFirebaseAuth } from '../../../server/adapters/auth/firebaseAuth.js';
import { FixedClock } from '../../../server/adapters/mock/fixedClock.js';
import { MockAuth } from '../../../server/adapters/mock/mockAuth.js';

describe('MockAuth', () => {
  const clock = new FixedClock('2026-12-03T00:00:00.000Z');

  it('round-trips ID token → session cookie → identity deterministically', async () => {
    const auth = new MockAuth(clock);
    const idToken = auth.issueIdToken({ uid: 'u1', email: 'u1@example.test' });
    expect(idToken).toBe(auth.issueIdToken({ uid: 'u1', email: 'u1@example.test' }));
    // auth_time은 Clock 기준 지금(2026-12-03T00:00:00Z = 1796256000초).
    expect(await auth.verifyIdToken(idToken)).toEqual({ uid: 'u1', email: 'u1@example.test', email_verified: true, auth_time: 1796256000 });
    const cookie = await auth.createSessionCookie(idToken, 60_000);
    expect(cookie).toBe(await auth.createSessionCookie(idToken, 60_000));
    expect(await auth.verifySessionCookie(cookie, true)).toMatchObject({ uid: 'u1' });
  });

  it('lets a test pick a stale auth_time for the ID token', async () => {
    const auth = new MockAuth(clock);
    const idToken = auth.issueIdToken({ uid: 'u1', email: 'u1@example.test', auth_time: 1796255000 });
    expect((await auth.verifyIdToken(idToken)).auth_time).toBe(1796255000);
  });

  it('rejects garbage, expired cookies and (when asked) revoked ones', async () => {
    const auth = new MockAuth(new FixedClock('2026-12-03T00:00:00.000Z'));
    await expect(auth.verifyIdToken('x')).rejects.toBeInstanceOf(AuthVerificationError);
    await expect(auth.verifyIdToken('MOCK_ID.@@@')).rejects.toBeInstanceOf(AuthVerificationError);
    await expect(auth.verifySessionCookie('MOCK_ID.abc', false)).rejects.toBeInstanceOf(AuthVerificationError);
    const cookie = auth.issueSessionCookie({ uid: 'u1', email: 'u1@example.test' }, 1000);
    auth.revokeSessions('u1');
    await expect(auth.verifySessionCookie(cookie, true)).rejects.toBeInstanceOf(AuthVerificationError);
    await expect(auth.verifySessionCookie(cookie, false)).resolves.toMatchObject({ uid: 'u1' });
  });

  it('derives the same uid for the same address without any Firebase project', async () => {
    const auth = new MockAuth(clock);
    const a = await auth.getOrCreateUserByEmail('qa@example.test');
    expect(a).toEqual(await new MockAuth(clock).getOrCreateUserByEmail('qa@example.test'));
    expect(a.uid).not.toBe((await auth.getOrCreateUserByEmail('other@example.test')).uid);
  });
});

describe('createFirebaseAuth (fake client, no network)', () => {
  function fakeClient() {
    return {
      verifyIdToken: vi.fn(),
      createSessionCookie: vi.fn(),
      verifySessionCookie: vi.fn(),
      getUserByEmail: vi.fn(),
      createUser: vi.fn(),
    };
  }
  const asClient = (fake: ReturnType<typeof fakeClient>) => () => fake as never;

  it('maps decoded tokens to identities and passes expiresIn / checkRevoked through', async () => {
    const fake = fakeClient();
    fake.verifyIdToken.mockResolvedValue({ uid: 'u1', email: 'u1@example.test', email_verified: true, extra: 'ignored' });
    fake.createSessionCookie.mockResolvedValue('cookie-value');
    fake.verifySessionCookie.mockResolvedValue({ uid: 'u1', email: 'u1@example.test' });
    const auth = createFirebaseAuth(asClient(fake));

    expect(await auth.verifyIdToken('t')).toEqual({ uid: 'u1', email: 'u1@example.test', email_verified: true });
    expect(await auth.createSessionCookie('t', 1209600000)).toBe('cookie-value');
    expect(fake.createSessionCookie).toHaveBeenCalledWith('t', { expiresIn: 1209600000 });
    expect(await auth.verifySessionCookie('c', true)).toEqual({ uid: 'u1', email: 'u1@example.test' });
    expect(fake.verifySessionCookie).toHaveBeenCalledWith('c', true);
  });

  it('turns every failure into a cause-free AuthVerificationError, including tokens without an email', async () => {
    const fake = fakeClient();
    fake.verifyIdToken.mockRejectedValue(new Error('token abc.def.ghi is expired'));
    fake.verifySessionCookie.mockResolvedValue({ uid: 'u1' });
    fake.createSessionCookie.mockRejectedValue(new Error('boom'));
    const auth = createFirebaseAuth(asClient(fake));
    for (const call of [auth.verifyIdToken('t'), auth.verifySessionCookie('c', false), auth.createSessionCookie('t', 1)]) {
      const error = await call.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(AuthVerificationError);
      expect((error as Error).message).not.toContain('abc.def');
      expect((error as Error).cause).toBeUndefined();
    }
  });

  it('getOrCreateUserByEmail reuses an existing user and creates a verified one only when missing', async () => {
    const fake = fakeClient();
    const auth = createFirebaseAuth(asClient(fake));
    fake.getUserByEmail.mockResolvedValueOnce({ uid: 'existing' });
    expect(await auth.getOrCreateUserByEmail('a@example.test')).toEqual({ uid: 'existing' });
    expect(fake.createUser).not.toHaveBeenCalled();

    fake.getUserByEmail.mockRejectedValueOnce({ code: 'auth/user-not-found' });
    fake.createUser.mockResolvedValueOnce({ uid: 'fresh' });
    expect(await auth.getOrCreateUserByEmail('b@example.test')).toEqual({ uid: 'fresh' });
    expect(fake.createUser).toHaveBeenCalledWith({ email: 'b@example.test', emailVerified: true });

    fake.getUserByEmail.mockRejectedValueOnce({ code: 'auth/internal-error' });
    await expect(auth.getOrCreateUserByEmail('c@example.test')).rejects.toMatchObject({ code: 'auth/internal-error' });
  });

  it('does not touch Firebase until a method is called (import-safe)', () => {
    const getClient = vi.fn();
    createFirebaseAuth(getClient);
    expect(getClient).not.toHaveBeenCalled();
  });
});
