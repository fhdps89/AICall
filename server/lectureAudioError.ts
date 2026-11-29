/**
 * Safe error classification and sanitization for morning lecture audio generation / rebuild.
 * Never copies raw error messages, URLs, API keys, or secrets into output fields.
 */

export const AUDIO_ERROR_STAGES = [
  'script',
  'tts',
  'fit',
  'encode',
  'save',
  'rebuild_timeout',
  'unknown',
] as const;
export type AudioErrorStage = (typeof AUDIO_ERROR_STAGES)[number];

export const AUDIO_ERROR_CODES = [
  'QUOTA',
  'QUOTA_DAILY',
  'MODEL_NOT_FOUND',
  'AUTH',
  'BAD_REQUEST',
  'UNAVAILABLE',
  'STEP_TIMEOUT',
  'REBUILD_TIMEOUT',
  'JOB_TIMEOUT',
  'CALL_BUDGET',
  'NO_AUDIO',
  'FIT_NO_CONVERGE',
  'DISK',
  'NETWORK',
  'UNKNOWN',
] as const;
export type AudioErrorCode = (typeof AUDIO_ERROR_CODES)[number];

export const GOOGLE_RPC_STATUSES = [
  'RESOURCE_EXHAUSTED',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
  'INVALID_ARGUMENT',
  'UNAVAILABLE',
  'INTERNAL',
  'DEADLINE_EXCEEDED',
] as const;
export type GoogleRpcStatus = (typeof GOOGLE_RPC_STATUSES)[number];

export const AUDIO_BACKUP_RESULTS = [
  'ok',
  'denied',
  'too_large',
  'timeout',
  'network',
  'http_error',
  'no_file',
  'not_current',
] as const;
export type AudioBackupResultKind = (typeof AUDIO_BACKUP_RESULTS)[number];

export interface LectureAudioError {
  stage: AudioErrorStage;
  code: AudioErrorCode;
  httpStatus: number | null;
  googleStatus: GoogleRpcStatus | null;
  quota: 'minute' | 'day' | null;
  retryDelaySec: number | null;
  attempts: number;
  completed: number;
  total: number;
  at: string;
  origin: 'local' | 'backup';
  segIndex?: number;
  segChars?: number;
  elapsedMs?: number;
  attemptMs?: number[];
  loopDelayMaxMs?: number;
  errName?: string;
}

export interface AudioBackupResult {
  target: 'firestore';
  result: AudioBackupResultKind;
  httpStatus: number | null;
  chunks: number | null;
  bytes: number | null;
  at: string;
}

export interface ClassifyAudioErrorContext {
  stage?: AudioErrorStage;
  attempts?: number;
  completed?: number;
  total?: number;
  at?: string;
  origin?: 'local' | 'backup';
}

const STAGE_SET = new Set<string>(AUDIO_ERROR_STAGES);
const CODE_SET = new Set<string>(AUDIO_ERROR_CODES);
const GOOGLE_STATUS_SET = new Set<string>(GOOGLE_RPC_STATUSES);
const BACKUP_RESULT_SET = new Set<string>(AUDIO_BACKUP_RESULTS);

const DISK_ERR_CODES = new Set(['ENOSPC', 'EACCES', 'EROFS', 'EIO']);
const NETWORK_ERR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export const AUDIO_CHUNK_MAX = 8;

export const AUDIO_COOLDOWN_DEFAULT_MS = 30 * 60 * 1000;
export const AUDIO_COOLDOWN_LONG_MS = 6 * 60 * 60 * 1000;

export const SAFE_ERR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

export function safeErrName(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as { name?: unknown; constructor?: { name?: unknown } };
  const raw =
    typeof obj.name === 'string' && obj.name
      ? obj.name
      : typeof obj.constructor?.name === 'string'
      ? obj.constructor.name
      : '';
  return SAFE_ERR_NAME_RE.test(raw) ? raw : undefined;
}

function validOptInt(v: unknown, max: number): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;
}

function validAttemptMs(v: unknown): number[] | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > 3) return undefined;
  const out: number[] = [];
  for (const item of v) {
    const n = validOptInt(item, 3_600_000);
    if (n === undefined) return undefined;
    out.push(n);
  }
  return out;
}

function validErrName(v: unknown): string | undefined {
  return typeof v === 'string' && SAFE_ERR_NAME_RE.test(v) ? v : undefined;
}

function validHttpStatus(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599 ? v : null;
}

function validNonNegInt(v: unknown, max = 10_000): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(max, Math.trunc(v)));
}

function validRetryDelaySec(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.max(0, Math.min(3600, Math.ceil(v)));
}

function validIsoAt(v: unknown, fallback?: string): string {
  if (typeof v === 'string' && v.length <= 40) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (fallback) return fallback;
  return new Date().toISOString();
}

function extractMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as any).message === 'string') {
    return (err as any).message;
  }
  return '';
}

function extractSysCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const obj = err as any;
  if (typeof obj.code === 'string') return obj.code;
  if (obj.cause && typeof obj.cause === 'object' && typeof obj.cause.code === 'string') {
    return obj.cause.code;
  }
  return '';
}

function extractGoogleStatus(err: unknown, msg: string): GoogleRpcStatus | null {
  if (err && typeof err === 'object') {
    const g = (err as any).googleStatus;
    if (typeof g === 'string' && GOOGLE_STATUS_SET.has(g)) return g as GoogleRpcStatus;
  }
  const m =
    /\b(RESOURCE_EXHAUSTED|NOT_FOUND|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b/.exec(
      msg
    );
  return m ? (m[1] as GoogleRpcStatus) : null;
}

function extractRetryDelaySec(err: unknown, msg: string): number | null {
  if (err && typeof err === 'object' && (err as any).retryDelaySec !== undefined) {
    const d = validRetryDelaySec((err as any).retryDelaySec);
    if (d !== null) return d;
  }
  const m =
    /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(msg) ||
    /\bretryDelay\s*[:=]\s*["']?(\d+(?:\.\d+)?)s/i.exec(msg);
  if (!m) return null;
  const parsed = Number(m[1]);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(3600, Math.ceil(parsed))) : null;
}

export function classifyLectureAudioError(
  err: unknown,
  ctx: ClassifyAudioErrorContext = {}
): LectureAudioError {
  const obj = err && typeof err === 'object' ? (err as any) : {};
  const msg = extractMessage(err);
  const sysCode = extractSysCode(err);

  let stage: AudioErrorStage =
    typeof obj.stage === 'string' && STAGE_SET.has(obj.stage)
      ? (obj.stage as AudioErrorStage)
      : ctx.stage && STAGE_SET.has(ctx.stage)
      ? ctx.stage
      : 'unknown';

  const httpStatus = validHttpStatus(obj.status) ?? validHttpStatus(obj.httpStatus);
  const googleStatus = extractGoogleStatus(err, msg);
  const retryDelaySec = extractRetryDelaySec(err, msg);
  const attempts = validNonNegInt(obj.attempts ?? ctx.attempts ?? 0, 3);
  const completed = validNonNegInt(obj.completed ?? ctx.completed ?? 0);
  const total = validNonNegInt(obj.total ?? ctx.total ?? 0);
  const at = validIsoAt(ctx.at);
  const origin: 'local' | 'backup' = ctx.origin === 'backup' ? 'backup' : 'local';
  const segIndex = validOptInt(obj.segIndex, 10_000);
  const segChars = validOptInt(obj.segChars, 100_000);
  const rawElapsed = obj.segElapsedMs !== undefined ? obj.segElapsedMs : obj.elapsedMs;
  const elapsedMs = validOptInt(rawElapsed, 3_600_000);
  const attemptMs = validAttemptMs(obj.attemptMs);
  const loopDelayMaxMs = validOptInt(obj.loopDelayMaxMs, 3_600_000);
  const errName = safeErrName(err);

  let code: AudioErrorCode = 'UNKNOWN';
  let quota: 'minute' | 'day' | null = null;

  if (/^audio rebuild timed out/.test(msg)) {
    code = 'REBUILD_TIMEOUT';
    stage = 'rebuild_timeout';
  } else if (/^lecture job timed out/.test(msg)) {
    // The whole script job ran out of time: not an audio rebuild timeout (LG-12). It follows the retry ladder.
    code = 'JOB_TIMEOUT';
  } else if (/^lecture call budget exceeded/.test(msg)) {
    code = 'CALL_BUDGET';
  } else if (/^lecture (?:TTS|script) timed out/.test(msg) || obj.name === 'TimeoutError') {
    code = 'STEP_TIMEOUT';
  } else if (/TTS 음성 데이터 없음/.test(msg)) {
    code = 'NO_AUDIO';
  } else if (/duration fit did not converge/.test(msg)) {
    code = 'FIT_NO_CONVERGE';
  } else if (DISK_ERR_CODES.has(sysCode)) {
    code = 'DISK';
  } else if (httpStatus === 429 || googleStatus === 'RESOURCE_EXHAUSTED') {
    if (/PerDay/.test(msg)) {
      code = 'QUOTA_DAILY';
      quota = 'day';
    } else {
      code = 'QUOTA';
      quota = 'minute';
    }
  } else if (httpStatus === 404 || googleStatus === 'NOT_FOUND') {
    code = 'MODEL_NOT_FOUND';
  } else if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    googleStatus === 'PERMISSION_DENIED' ||
    googleStatus === 'UNAUTHENTICATED' ||
    /API_KEY_INVALID|API key not valid/i.test(msg)
  ) {
    code = 'AUTH';
  } else if (httpStatus === 400 || googleStatus === 'INVALID_ARGUMENT') {
    code = 'BAD_REQUEST';
  } else if (
    (httpStatus !== null && httpStatus >= 500 && httpStatus <= 599) ||
    googleStatus === 'UNAVAILABLE' ||
    googleStatus === 'INTERNAL' ||
    googleStatus === 'DEADLINE_EXCEEDED'
  ) {
    code = 'UNAVAILABLE';
  } else if (/fetch failed/i.test(msg) || NETWORK_ERR_CODES.has(sysCode)) {
    code = 'NETWORK';
  }

  return {
    stage,
    code,
    httpStatus,
    googleStatus,
    quota,
    retryDelaySec,
    attempts,
    completed,
    total,
    at,
    origin,
    ...(segIndex !== undefined ? { segIndex } : {}),
    ...(segChars !== undefined ? { segChars } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(attemptMs !== undefined ? { attemptMs } : {}),
    ...(loopDelayMaxMs !== undefined ? { loopDelayMaxMs } : {}),
    ...(errName !== undefined ? { errName } : {}),
  };
}

export function sanitizeAudioError(raw: unknown): LectureAudioError | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.code !== 'string' || !CODE_SET.has(r.code)) return undefined;
  const stage: AudioErrorStage =
    typeof r.stage === 'string' && STAGE_SET.has(r.stage) ? (r.stage as AudioErrorStage) : 'unknown';
  const code = r.code as AudioErrorCode;
  const httpStatus = validHttpStatus(r.httpStatus);
  const googleStatus =
    typeof r.googleStatus === 'string' && GOOGLE_STATUS_SET.has(r.googleStatus)
      ? (r.googleStatus as GoogleRpcStatus)
      : null;
  const quota: 'minute' | 'day' | null =
    r.quota === 'minute' || r.quota === 'day' ? r.quota : null;
  const retryDelaySec = validRetryDelaySec(r.retryDelaySec);
  const attempts = validNonNegInt(r.attempts, 3);
  const completed = validNonNegInt(r.completed);
  const total = validNonNegInt(r.total);
  const at = validIsoAt(r.at);
  const origin: 'local' | 'backup' = r.origin === 'backup' ? 'backup' : 'local';
  const segIndex = validOptInt(r.segIndex, 10_000);
  const segChars = validOptInt(r.segChars, 100_000);
  const elapsedMs = validOptInt(r.elapsedMs, 3_600_000);
  const attemptMs = validAttemptMs(r.attemptMs);
  const loopDelayMaxMs = validOptInt(r.loopDelayMaxMs, 3_600_000);
  const errName = validErrName(r.errName);

  return {
    stage,
    code,
    httpStatus,
    googleStatus,
    quota,
    retryDelaySec,
    attempts,
    completed,
    total,
    at,
    origin,
    ...(segIndex !== undefined ? { segIndex } : {}),
    ...(segChars !== undefined ? { segChars } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(attemptMs !== undefined ? { attemptMs } : {}),
    ...(loopDelayMaxMs !== undefined ? { loopDelayMaxMs } : {}),
    ...(errName !== undefined ? { errName } : {}),
  };
}

export function sanitizeAudioBackupResult(raw: unknown): AudioBackupResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.target !== 'firestore') return undefined;
  if (typeof r.result !== 'string' || !BACKUP_RESULT_SET.has(r.result)) return undefined;
  const httpStatus = validHttpStatus(r.httpStatus);
  const chunks =
    typeof r.chunks === 'number' && Number.isInteger(r.chunks) && r.chunks >= 0 && r.chunks <= 1000
      ? r.chunks
      : null;
  const bytes =
    typeof r.bytes === 'number' && Number.isInteger(r.bytes) && r.bytes >= 0 && r.bytes <= 100_000_000
      ? r.bytes
      : null;
  const at = validIsoAt(r.at);
  return {
    target: 'firestore',
    result: r.result as AudioBackupResultKind,
    httpStatus,
    chunks,
    bytes,
    at,
  };
}

/** Retry ladder for transient failures: 30 s, then 5 min, then the default 30 min (2026-11-29). */
export const AUDIO_COOLDOWN_LADDER_MS = [30_000, 300_000] as const;
export const AUDIO_COOLDOWN_QUOTA_MIN_MS = 60_000;
export const AUDIO_COOLDOWN_QUOTA_MAX_MS = 300_000;
export const AUDIO_COOLDOWN_QUOTA_DEFAULT_MS = 120_000;

const LADDER_CODES: ReadonlySet<AudioErrorCode> = new Set<AudioErrorCode>([
  'STEP_TIMEOUT',
  'JOB_TIMEOUT',
  'UNAVAILABLE',
  'NETWORK',
  'NO_AUDIO',
  'UNKNOWN',
]);

/**
 * How long to wait before the next automatic attempt.
 * - QUOTA_DAILY/AUTH/MODEL_NOT_FOUND/BAD_REQUEST: 6 h (retrying cannot help).
 * - QUOTA (per-minute 429): the server's retry delay clamped to 1–5 min (default 2 min).
 * - STEP_TIMEOUT/JOB_TIMEOUT/UNAVAILABLE/NETWORK/NO_AUDIO/UNKNOWN: ladder by consecutive failures
 *   (`failStreak`, 1-based): 30 s, 5 min, then 30 min.
 * - anything else (REBUILD_TIMEOUT, CALL_BUDGET, DISK, FIT_NO_CONVERGE): 30 min.
 */
export function cooldownMsFor(
  code: AudioErrorCode,
  opts: { failStreak?: number; retryDelaySec?: number | null } = {}
): number {
  if (
    code === 'QUOTA_DAILY' ||
    code === 'AUTH' ||
    code === 'MODEL_NOT_FOUND' ||
    code === 'BAD_REQUEST'
  ) {
    return AUDIO_COOLDOWN_LONG_MS;
  }
  const streak = Math.max(1, Math.trunc(opts.failStreak ?? 1));
  if (code === 'QUOTA') {
    if (streak >= 3) return AUDIO_COOLDOWN_DEFAULT_MS;
    const hinted =
      typeof opts.retryDelaySec === 'number' && opts.retryDelaySec > 0
        ? opts.retryDelaySec * 1000
        : AUDIO_COOLDOWN_QUOTA_DEFAULT_MS;
    return Math.min(AUDIO_COOLDOWN_QUOTA_MAX_MS, Math.max(AUDIO_COOLDOWN_QUOTA_MIN_MS, hinted));
  }
  if (LADDER_CODES.has(code)) {
    return AUDIO_COOLDOWN_LADDER_MS[streak - 1] ?? AUDIO_COOLDOWN_DEFAULT_MS;
  }
  return AUDIO_COOLDOWN_DEFAULT_MS;
}

export function retryableFor(code: AudioErrorCode): boolean {
  return (
    code !== 'QUOTA' &&
    code !== 'AUTH' &&
    code !== 'MODEL_NOT_FOUND' &&
    code !== 'BAD_REQUEST' &&
    code !== 'QUOTA_DAILY'
  );
}
