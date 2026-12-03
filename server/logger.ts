import { createHash } from 'node:crypto';
import { SystemClock, type Clock } from './adapters/clock.js';

export interface LogFields {
  call_id?: string | null;
  job_id?: string | null;
  account_kind?: string | null;
  stage?: string | null;
  status?: string | null;
  latency_ms?: number | null;
  cost_usd?: number | null;
  extra?: Record<string, unknown>;
}

export interface LogOptions {
  clock?: Clock;
  sink?: (line: string) => void;
}

const MAX_STRING_LENGTH = 500;
const MAX_DEPTH = 8;
// 키는 소문자로 바꾸고 '-'와 공백을 '_'로 바꾼 뒤 비교한다. 이 조각을 하나라도 포함하면 값째 버린다.
const FORBIDDEN_KEY_PARTS = [
  'transcript',
  'text',
  'email',
  'token',
  'cookie',
  'secret',
  'authorization',
  'password',
  'api_key',
  'apikey',
  'private_key',
  'credential',
  'bearer',
  'auth',
  'session',
  'utterance',
  'content',
  'body',
  'message_text',
  'x_goog_api_key',
  'x_internal_secret',
];
const FORBIDDEN_KEY_EXACT = new Set(['key']);
const RESERVED_KEYS = new Set([
  'ts',
  'call_id',
  'job_id',
  'account_kind',
  'stage',
  'status',
  'latency_ms',
  'cost_usd',
]);
const EMAIL_LIKE = /[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/;
// 값 안에 섞여 들어온 자격 증명 모양은 해당 부분만 가린다.
const REDACTED = '[redacted]';
const VALUE_REDACTIONS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /[?&](token|key|api_key|access_token|secret)=[^&\s]+/gi,
  /(ya29\.|AIza|eyJ)[A-Za-z0-9._-]{10,}/g,
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[- ]/g, '_');
}

function isForbiddenKey(normalized: string): boolean {
  return FORBIDDEN_KEY_EXACT.has(normalized) || FORBIDDEN_KEY_PARTS.some((part) => normalized.includes(part));
}

function isUidKey(normalized: string): boolean {
  return normalized.endsWith('uid');
}

function hashUid(value: unknown): string {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

function sanitizeString(value: string): string {
  if (EMAIL_LIKE.test(value)) {
    return REDACTED;
  }
  // 자르기 전에 가려서, 경계에 걸친 토큰 조각이 남지 않게 한다.
  const redacted = VALUE_REDACTIONS.reduce((text, pattern) => text.replace(pattern, REDACTED), value);
  return redacted.length > MAX_STRING_LENGTH ? redacted.slice(0, MAX_STRING_LENGTH) : redacted;
}

function sanitizeValue(value: unknown, ancestors: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') {
    return sanitizeString(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  if (ancestors.has(value)) {
    return '[circular]';
  }
  if (depth >= MAX_DEPTH) {
    return '[truncated]';
  }
  ancestors.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    result = value.map((item) => sanitizeValue(item, ancestors, depth + 1));
  } else if (value instanceof Date) {
    result = Number.isFinite(value.getTime()) ? value.toISOString() : null;
  } else {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const normalized = normalizeKey(key);
      if (isForbiddenKey(normalized)) {
        continue;
      }
      out[key] = isUidKey(normalized) ? hashUid(child) : sanitizeValue(child, ancestors, depth + 1);
    }
    result = out;
  }
  // 조상 경로만 순환 판정에 쓰므로 같은 객체가 형제 위치에 두 번 나와도 순환이 아니다.
  ancestors.delete(value);
  return result;
}

export function sanitizeExtra(extra: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeValue(extra, new WeakSet<object>(), 0);
  return typeof sanitized === 'object' && sanitized !== null ? (sanitized as Record<string, unknown>) : {};
}

function nullable<T>(value: T | null | undefined): T | null {
  return value === undefined ? null : value;
}

function nullableString(value: string | null | undefined): string | null {
  return value === undefined || value === null ? null : sanitizeString(value);
}

/**
 * 한 줄 JSON 로그 문자열을 만드는 순수 함수. 던지지 않는다.
 */
export function buildLogLine(fields: LogFields, now: Date): string {
  try {
    const ts = Number.isFinite(now.getTime()) ? now.toISOString() : null;
    const idFields =
      fields.call_id !== undefined && fields.call_id !== null
        ? { call_id: sanitizeString(fields.call_id) }
        : fields.job_id !== undefined && fields.job_id !== null
          ? { job_id: sanitizeString(fields.job_id) }
          : { call_id: null };
    const record: Record<string, unknown> = {
      ts,
      ...idFields,
      account_kind: nullableString(fields.account_kind),
      stage: nullableString(fields.stage),
      status: nullableString(fields.status),
      latency_ms: nullable(fields.latency_ms),
      cost_usd: nullable(fields.cost_usd),
    };
    if (fields.extra !== undefined) {
      for (const [key, value] of Object.entries(sanitizeExtra(fields.extra))) {
        if (!RESERVED_KEYS.has(key)) {
          record[key] = value;
        }
      }
    }
    return JSON.stringify(record);
  } catch {
    return JSON.stringify({
      ts: null,
      call_id: null,
      account_kind: null,
      stage: 'logger',
      status: 'error',
      latency_ms: null,
      cost_usd: null,
    });
  }
}

function defaultSink(line: string): void {
  console.log(line);
}

const defaultClock: Clock = new SystemClock();

/**
 * 서버의 유일한 stdout 출력 지점. 어떤 입력에도 던지지 않는다.
 */
export function log(fields: LogFields, options: LogOptions = {}): void {
  const clock = options.clock ?? defaultClock;
  const sink = options.sink ?? defaultSink;
  try {
    sink(buildLogLine(fields, clock.now()));
  } catch {
    // 로거는 호출자를 깨뜨리지 않는다.
  }
}
