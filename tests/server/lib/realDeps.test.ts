import { describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';

const appMocks = vi.hoisted(() => ({
  getApps: vi.fn(() => [] as Array<{ name: string }>),
  initializeApp: vi.fn(),
  cert: vi.fn((value: unknown) => value),
}));
vi.mock('firebase-admin/app', () => appMocks);
vi.mock('firebase-admin/firestore', () => ({ getFirestore: vi.fn(() => ({ settings: vi.fn() })) }));

describe('createRealDeps', () => {
  it('builds the dependency bag without initializing Firebase (lazy until first use)', async () => {
    const { createRealDeps } = await import('../../../server/lib/realDeps.js');
    const deps = createRealDeps(
      { FIREBASE_SERVICE_ACCOUNT_JSON: 'FAKE_NOT_JSON', ONCALL_V2_INTERNAL_SECRET: 'FAKE_SECRET', ONCALL_V2_ALLOWED_ORIGINS: 'http://localhost:5173/, https://x.example.test' },
      new FixedClock('2026-12-03T00:00:00.000Z'),
    );
    expect(appMocks.initializeApp).not.toHaveBeenCalled();
    expect(appMocks.getApps).not.toHaveBeenCalled();
    expect(deps.internalSecret).toBe('FAKE_SECRET');
    expect(deps.allowedOrigins).toEqual(['http://localhost:5173', 'https://x.example.test']);
  });

  it('surfaces a malformed service-account JSON on first use, without echoing it', async () => {
    const { createRealDeps } = await import('../../../server/lib/realDeps.js');
    const deps = createRealDeps(
      { FIREBASE_SERVICE_ACCOUNT_JSON: 'FAKE_NOT_JSON_SENTINEL', ONCALL_V2_INTERNAL_SECRET: 'FAKE_SECRET' },
      new FixedClock('2026-12-03T00:00:00.000Z'),
    );
    const error = await deps.db.get('accounts/x').then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).not.toContain('SENTINEL');
  });
});
