import { createHash } from 'node:crypto';
import type { AccountKind, KstDate, OpsAlertCode } from '../../shared/types/common.js';
import { OPS_ALERT_CODES } from '../../shared/types/common.js';
import { isKstDateString } from './schema/common.js';

/**
 * 문서 키 규칙(§3.1).
 *  - usage_daily:  `${uid}_${date}`            (date = 'YYYY-MM-DD', 통화는 started_at의 kstDate 귀속)
 *  - ops_alerts:   `${date}_${code}`, test 계정은 `${date}_TEST_${code}`
 *  - push_subs:    sha256(endpoint) 16진수
 *  - lecture_jobs: `${uid}_${date}`
 *  - lectures:     `${date}`
 * 스펙의 `{date_yyyy_mm_dd}` 표기는 자리 표시일 뿐이고, 키 규칙 문단과 `/api/lectures/:date`가 KstDate 그대로
 * ('YYYY-MM-DD')를 쓰므로 하이픈을 바꾸지 않는다.
 */

function assertDate(date: string): asserts date is KstDate {
  if (!isKstDateString(date)) {
    throw new RangeError(`invalid KstDate: ${date}`);
  }
}

// uid에는 '/'가 없어야 문서 ID로 쓸 수 있다.
function assertUid(uid: string): void {
  if (uid.length === 0 || uid.includes('/')) {
    throw new RangeError('invalid uid for document key');
  }
}

export function usageDailyKey(uid: string, date: KstDate): string {
  assertUid(uid);
  assertDate(date);
  return `${uid}_${date}`;
}

export function opsAlertKey(date: KstDate, code: OpsAlertCode, accountKind: AccountKind): string {
  assertDate(date);
  if (!(OPS_ALERT_CODES as readonly string[]).includes(code)) {
    throw new RangeError(`unknown ops alert code: ${code}`);
  }
  return accountKind === 'test' ? `${date}_TEST_${code}` : `${date}_${code}`;
}

export function pushSubKey(endpoint: string): string {
  if (endpoint.length === 0) {
    throw new RangeError('endpoint must not be empty');
  }
  return createHash('sha256').update(endpoint).digest('hex');
}

export function lectureJobKey(uid: string, date: KstDate): string {
  assertUid(uid);
  assertDate(date);
  return `${uid}_${date}`;
}

export function lectureDocKey(date: KstDate): string {
  assertDate(date);
  return date;
}

export function isUsageDailyKey(key: string): boolean {
  const match = /^(.+)_(\d{4}-\d{2}-\d{2})$/.exec(key);
  return match !== null && !(match[1] as string).includes('/') && isKstDateString(match[2] as string);
}

export function isOpsAlertKey(key: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})_(?:TEST_)?([A-Z0-9_]+)$/.exec(key);
  return (
    match !== null &&
    isKstDateString(match[1] as string) &&
    (OPS_ALERT_CODES as readonly string[]).includes(match[2] as string)
  );
}

export function isPushSubKey(key: string): boolean {
  return /^[0-9a-f]{64}$/.test(key);
}
