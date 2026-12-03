import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appMocks = vi.hoisted(() => ({
  apps: [] as Array<{ name: string }>,
  getApps: vi.fn(),
  initializeApp: vi.fn(),
  cert: vi.fn(),
}));
const settings = vi.hoisted(() => vi.fn());

vi.mock('firebase-admin/app', () => ({
  getApps: appMocks.getApps,
  initializeApp: appMocks.initializeApp,
  cert: appMocks.cert,
}));
vi.mock('firebase-admin/firestore', () => ({
  getFirestore: vi.fn(() => ({ settings })),
}));

async function load(): Promise<typeof import('../../../server/lib/firestore.js')> {
  vi.resetModules();
  return import('../../../server/lib/firestore.js');
}

describe('initAdminFirestore', () => {
  beforeEach(() => {
    appMocks.apps = [];
    appMocks.getApps.mockImplementation(() => appMocks.apps);
    appMocks.initializeApp.mockImplementation((_options: unknown, name: string) => {
      const app = { name };
      appMocks.apps.push(app);
      return app;
    });
    appMocks.cert.mockImplementation((value: unknown) => value);
    settings.mockClear();
    appMocks.initializeApp.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('throws a generic error with no cause and none of the input when the JSON does not parse', async () => {
    const { initAdminFirestore } = await load();
    const input = '{"private_key": "SECRET-KEY-MATERIAL", oops';
    let caught: unknown;
    try {
      initAdminFirestore(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.constructor).toBe(Error);
    expect(error.cause).toBeUndefined();
    expect(error.message).not.toContain('SECRET');
    expect(error.message).not.toContain('oops');
    expect(error.stack ?? '').not.toContain('SECRET');
    expect(appMocks.initializeApp).not.toHaveBeenCalled();
  });

  it('calls settings() when this call created the app', async () => {
    const { initAdminFirestore } = await load();
    initAdminFirestore('{"project_id":"demo"}');
    expect(appMocks.initializeApp).toHaveBeenCalledTimes(1);
    expect(settings).toHaveBeenCalledTimes(1);
    expect(settings).toHaveBeenCalledWith({ ignoreUndefinedProperties: true });
  });

  it('does not call settings() when the app already exists', async () => {
    appMocks.apps.push({ name: 'onecall-v2' });
    const { initAdminFirestore } = await load();
    initAdminFirestore('not even json');
    expect(appMocks.initializeApp).not.toHaveBeenCalled();
    expect(settings).not.toHaveBeenCalled();
  });
});
