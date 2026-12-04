import { describe, expect, it, vi } from 'vitest';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import {
  assertRequiredSecretsOrExit,
  checkRequiredSecrets,
  REQUIRED_SECRETS_DRIVE,
  REQUIRED_SECRETS_S0_1,
  REQUIRED_SECRETS_V2_STARTUP,
  REQUIRED_SECRETS_VAPID,
} from '../../../server/config/env.js';
import { startServer } from '../../../server/index.js';

const FAKE_SA_VALUE = 'FAKE_FIREBASE_SERVICE_ACCOUNT_JSON_VALUE';
const FAKE_INTERNAL_VALUE = 'FAKE_INTERNAL_SECRET_VALUE_32_BYTES_MIN';

describe('server/config/env', () => {
  it('defines S0-1 required secrets without later-stage Drive or VAPID secrets', () => {
    expect(REQUIRED_SECRETS_S0_1).toEqual([
      'FIREBASE_SERVICE_ACCOUNT_JSON',
      'ONCALL_V2_INTERNAL_SECRET',
    ]);
    expect(REQUIRED_SECRETS_DRIVE.length).toBeGreaterThan(0);
    expect(REQUIRED_SECRETS_VAPID.length).toBeGreaterThan(0);
  });

  it('passes when all required S0-1 secrets are present', () => {
    const env = {
      FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_VALUE,
      ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_VALUE,
    };
    const exit = vi.fn();
    const log = vi.fn();

    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_S0_1)).toEqual([]);
    assertRequiredSecretsOrExit(env, REQUIRED_SECRETS_S0_1, exit, log);

    expect(exit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('rejects when FIREBASE_SERVICE_ACCOUNT_JSON is missing and logs only missing name', () => {
    const env = {
      ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_VALUE,
    };
    const exit = vi.fn();
    const log = vi.fn();

    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_S0_1)).toEqual([
      'FIREBASE_SERVICE_ACCOUNT_JSON',
    ]);
    assertRequiredSecretsOrExit(env, REQUIRED_SECRETS_S0_1, exit, log);

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledTimes(1);
    const loggedMessage = String(log.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).toContain('FIREBASE_SERVICE_ACCOUNT_JSON');
    expect(loggedMessage).not.toContain('ONCALL_V2_INTERNAL_SECRET');
    expect(loggedMessage).not.toContain(FAKE_INTERNAL_VALUE);
    expect(loggedMessage).not.toContain(FAKE_SA_VALUE);
  });

  it('rejects when ONCALL_V2_INTERNAL_SECRET is missing and logs only missing name', () => {
    const env = {
      FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_VALUE,
    };
    const exit = vi.fn();
    const log = vi.fn();

    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_S0_1)).toEqual([
      'ONCALL_V2_INTERNAL_SECRET',
    ]);
    assertRequiredSecretsOrExit(env, REQUIRED_SECRETS_S0_1, exit, log);

    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledTimes(1);
    const loggedMessage = String(log.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).toContain('ONCALL_V2_INTERNAL_SECRET');
    expect(loggedMessage).not.toContain('FIREBASE_SERVICE_ACCOUNT_JSON');
    expect(loggedMessage).not.toContain(FAKE_SA_VALUE);
    expect(loggedMessage).not.toContain(FAKE_INTERNAL_VALUE);
  });

  it('rejects when both required secrets are missing', () => {
    const env = {};
    const exit = vi.fn();
    const log = vi.fn();

    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_S0_1)).toEqual([
      'FIREBASE_SERVICE_ACCOUNT_JSON',
      'ONCALL_V2_INTERNAL_SECRET',
    ]);
    assertRequiredSecretsOrExit(env, REQUIRED_SECRETS_S0_1, exit, log);

    expect(exit).toHaveBeenCalledWith(1);
    const loggedMessage = String(log.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).toContain('FIREBASE_SERVICE_ACCOUNT_JSON');
    expect(loggedMessage).toContain('ONCALL_V2_INTERNAL_SECRET');
  });

  it('treats empty string and whitespace-only values as missing', () => {
    const env = {
      FIREBASE_SERVICE_ACCOUNT_JSON: '',
      ONCALL_V2_INTERNAL_SECRET: '   \t\n ',
    };
    const exit = vi.fn();
    const log = vi.fn();

    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_S0_1)).toEqual([
      'FIREBASE_SERVICE_ACCOUNT_JSON',
      'ONCALL_V2_INTERNAL_SECRET',
    ]);
    assertRequiredSecretsOrExit(env, REQUIRED_SECRETS_S0_1, exit, log);

    expect(exit).toHaveBeenCalledWith(1);
    const loggedMessage = String(log.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).not.toContain(FAKE_SA_VALUE);
    expect(loggedMessage).not.toContain(FAKE_INTERNAL_VALUE);
  });

  it('checks secret names case-sensitively', () => {
    const env = {
      firebase_service_account_json: FAKE_SA_VALUE,
      oncall_v2_internal_secret: FAKE_INTERNAL_VALUE,
    };
    const exit = vi.fn();
    const log = vi.fn();

    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_S0_1)).toEqual([
      'FIREBASE_SERVICE_ACCOUNT_JSON',
      'ONCALL_V2_INTERNAL_SECRET',
    ]);
    assertRequiredSecretsOrExit(env, REQUIRED_SECRETS_S0_1, exit, log);

    expect(exit).toHaveBeenCalledWith(1);
    const loggedMessage = String(log.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).not.toContain(FAKE_SA_VALUE);
    expect(loggedMessage).not.toContain(FAKE_INTERNAL_VALUE);
  });

  describe('S5-1 VAPID 필수(수용 6)', () => {
    const FAKE_VAPID = {
      ONCALL_V2_VAPID_PUBLIC_KEY: 'FAKE_VAPID_PUBLIC_VALUE_S5_1',
      ONCALL_V2_VAPID_PRIVATE_KEY: 'FAKE_VAPID_PRIVATE_VALUE_S5_1',
      ONCALL_V2_VAPID_SUBJECT: 'mailto:fake-vapid@example.test',
    };
    const BASE = {
      FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_VALUE,
      ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_VALUE,
      ONCALL_V2_DRIVE_CLIENT_ID: 'FAKE_DRIVE_CLIENT_ID_S5_1',
      ONCALL_V2_DRIVE_CLIENT_SECRET: 'FAKE_DRIVE_CLIENT_SECRET_S5_1',
      ONCALL_V2_DRIVE_REFRESH_TOKEN: 'FAKE_DRIVE_REFRESH_TOKEN_S5_1',
    };

    it('새 서버 기동 필수 목록에 VAPID 3개가 들고, S0-1 목록(게시 진입점과 무관)에는 없다', () => {
      expect(REQUIRED_SECRETS_VAPID).toEqual(['ONCALL_V2_VAPID_PUBLIC_KEY', 'ONCALL_V2_VAPID_PRIVATE_KEY', 'ONCALL_V2_VAPID_SUBJECT']);
      for (const name of REQUIRED_SECRETS_VAPID) {
        expect(REQUIRED_SECRETS_V2_STARTUP as readonly string[]).toContain(name);
        expect(REQUIRED_SECRETS_S0_1 as readonly string[]).not.toContain(name);
      }
      expect(checkRequiredSecrets({ ...BASE, ...FAKE_VAPID }, REQUIRED_SECRETS_V2_STARTUP)).toEqual([]);
    });

    for (const missing of ['ONCALL_V2_VAPID_PUBLIC_KEY', 'ONCALL_V2_VAPID_PRIVATE_KEY', 'ONCALL_V2_VAPID_SUBJECT'] as const) {
      it(`${missing}가 없거나 공백이면 listen 전에 exit(1)하고 이름만 남긴다(값은 남기지 않는다)`, async () => {
        for (const value of [undefined, '   ']) {
          const env: Record<string, string | undefined> = { ...BASE, ...FAKE_VAPID };
          if (value === undefined) delete env[missing];
          else env[missing] = value;
          const lines: string[] = [];
          const exit = vi.fn();
          const server = await startServer({ env, exit, port: 0, sink: (line) => lines.push(line), drive: new MockDriveStore() });
          expect(server).toBeUndefined();
          expect(exit).toHaveBeenCalledWith(1);
          const text = lines.join('\n');
          expect(text).toContain(missing);
          for (const secret of [...Object.values(BASE), ...Object.values(FAKE_VAPID)]) {
            expect(text).not.toContain(secret);
          }
        }
      });
    }
  });
});
