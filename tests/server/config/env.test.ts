import { describe, expect, it, vi } from 'vitest';
import {
  assertRequiredSecretsOrExit,
  checkRequiredSecrets,
  REQUIRED_SECRETS_DRIVE,
  REQUIRED_SECRETS_S0_1,
  REQUIRED_SECRETS_VAPID,
} from '../../../server/config/env.js';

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
});
