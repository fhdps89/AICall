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

/** `ONCALL_V2_DRIVE_FOLDER_ID`는 선택. `system_state/drive`에 루트가 없을 때만 루트 `원콜V2`의 시작값으로 한 번 쓴다. */
export const OPTIONAL_SECRETS_DRIVE = ['ONCALL_V2_DRIVE_FOLDER_ID'] as const;

/** 웹 푸시 VAPID 3개(S5-1부터 새 서버 기동 필수, §1.5 보완 확정안 24). */
export const REQUIRED_SECRETS_VAPID = [
  'ONCALL_V2_VAPID_PUBLIC_KEY',
  'ONCALL_V2_VAPID_PRIVATE_KEY',
  'ONCALL_V2_VAPID_SUBJECT',
] as const;

/**
 * 새 서버(`server/index.ts`, `npm run serve:v2`)의 기동 필수 비밀: S0-1 둘 + 드라이브 3개(S1-4) + VAPID 3개(S5-1).
 * 드라이브·VAPID를 `REQUIRED_SECRETS_S0_1`에 넣지 않은 이유: 게시 진입점(루트 server.ts, `npm start`)은 이 파일의 목록을 쓰지 않고
 * 비밀이 없어도 죽지 않아야 한다. 드라이브·VAPID 비밀을 필수로 거는 곳은 새 서버 기동 경로 하나다.
 */
export const REQUIRED_SECRETS_V2_STARTUP = [
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'ONCALL_V2_INTERNAL_SECRET',
  'ONCALL_V2_DRIVE_CLIENT_ID',
  'ONCALL_V2_DRIVE_CLIENT_SECRET',
  'ONCALL_V2_DRIVE_REFRESH_TOKEN',
  ...REQUIRED_SECRETS_VAPID,
] as const;

export const OPTIONAL_SECRETS_ADMIN = ['ONCALL_V2_METRICS_ADMIN_EMAILS'] as const;

/**
 * `ONCALL_V2_METRICS_ADMIN_EMAILS`(선택, 쉼표 구분)를 소문자 이메일 목록으로 푼다(S3-3, API-21).
 * 기동 fail-closed 목록에 넣지 않는다: 없거나 비었으면 빈 목록이고, 그러면 `GET /api/metrics`는 전원 403이다.
 */
export function parseMetricsAdminEmails(env: EnvMap): string[] {
  const raw = env.ONCALL_V2_METRICS_ADMIN_EMAILS ?? '';
  return [...new Set(raw.split(',').map((item) => item.trim().toLowerCase()).filter((item) => item.length > 0))];
}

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

/**
 * 녹음 인코더(S3-1): ffmpeg(libmp3lame)와 lamejs 가운데 하나는 있어야 한다. 둘 다 없으면 기동을 거부한다.
 * 어느 쪽이 쓰였는지는 로그 값(`encoder`)으로만 남기고, 경로는 쓰지 않는다.
 */
export function assertEncoderAvailableOrExit(
  availability: { ffmpeg: boolean; lamejs: boolean },
  exit: (code: number) => void,
  log: (message: string) => void,
): void {
  if (!availability.ffmpeg && !availability.lamejs) {
    log('No MP3 encoder available: install ffmpeg (libmp3lame) or lamejs');
    exit(1);
  }
}
