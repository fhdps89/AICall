export type EnvMap = Record<string, string | undefined>;

/**
 * Required secrets for S0-1 startup fail-closed check (§1.5).
 */
export const REQUIRED_SECRETS_S0_1 = [
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'ONCALL_V2_INTERNAL_SECRET',
] as const;

/**
 * Later-stage required/optional secret names (§1.5).
 * Defined as constants here; not checked at S0-1 startup.
 */
export const REQUIRED_SECRETS_DRIVE = [
  'ONCALL_V2_DRIVE_CLIENT_ID',
  'ONCALL_V2_DRIVE_CLIENT_SECRET',
  'ONCALL_V2_DRIVE_REFRESH_TOKEN',
] as const;

export const OPTIONAL_SECRETS_DRIVE = ['ONCALL_V2_DRIVE_FOLDER_ID'] as const;

export const REQUIRED_SECRETS_VAPID = [
  'ONCALL_V2_VAPID_PUBLIC_KEY',
  'ONCALL_V2_VAPID_PRIVATE_KEY',
  'ONCALL_V2_VAPID_SUBJECT',
] as const;

export const OPTIONAL_SECRETS_ADMIN = ['ONCALL_V2_METRICS_ADMIN_EMAILS'] as const;

// [미확인] S0-1에서 서비스 계정 키 발급이 막힐 때만 대체안으로 확정
export const ALTERNATIVE_SECRET_SERVER_UID = 'SERVER_UID'; // TODO(S0-1): confirm

/**
 * Returns secret names that are missing, empty, or whitespace-only.
 * Secret name lookup is strictly case-sensitive.
 */
export function checkRequiredSecrets(env: EnvMap, names: readonly string[]): string[] {
  const missing: string[] = [];
  for (const name of names) {
    const hasOwn = Object.prototype.hasOwnProperty.call(env, name);
    const value = hasOwn ? env[name] : undefined;
    if (typeof value !== 'string' || value.trim().length === 0) {
      missing.push(name);
    }
  }
  return missing;
}

/**
 * Fail-closed startup guard: logs only missing secret names and exits with code 1.
 * Never logs secret values, lengths, or prefixes.
 */
export function assertRequiredSecretsOrExit(
  env: EnvMap,
  names: readonly string[],
  exit: (code: number) => void,
  log: (message: string) => void,
): void {
  const missing = checkRequiredSecrets(env, names);
  if (missing.length > 0) {
    log(`Missing required secrets: ${missing.join(', ')}`);
    exit(1);
  }
}
