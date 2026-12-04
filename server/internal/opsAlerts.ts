import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../adapters/clock.js';
import { OPS_ALERT_CODES, type AccountKind, type OpsAlertCode } from '../../shared/types/common.js';
import { DocumentAlreadyExistsError, createValidated, type Db } from '../lib/firestore.js';
import { opsAlertKey } from '../lib/keys.js';
import { kstDate } from '../lib/kstDate.js';
import { TEST_ALERTS_ENABLED } from '../config/caps.js';
import { OPS_ALERT_DETAIL_MAX, OpsAlertSchema } from '../lib/schema/index.js';

const EMAIL_LIKE = /[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g;
const REDACTED = '[redacted]';

export class UnknownOpsAlertCodeError extends Error {
  readonly code = 'UNKNOWN_OPS_ALERT_CODE';
  constructor(code: string) {
    super(`unknown ops alert code: ${code}`);
    this.name = 'UnknownOpsAlertCodeError';
  }
}

export interface RaiseOpsAlertResult {
  key: string;
  /** false면 같은 날짜·코드 경보가 이미 있어 아무것도 쓰지 않았다. */
  created: boolean;
}

/** 이메일 모양 문자열을 가리고 제어 문자를 공백으로 바꾼 뒤 200 코드 포인트로 자른다(서로게이트 쌍을 가르지 않는다). */
export function sanitizeOpsAlertDetail(detail: string): string {
  const cleaned = detail.replace(EMAIL_LIKE, REDACTED).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return Array.from(cleaned).slice(0, OPS_ALERT_DETAIL_MAX).join('');
}

/**
 * 운영 경보 문서 생성(§2.4: 모듈 밖 공용 운영 헬퍼, 생성 전용·수정 금지).
 * 같은 날짜·코드(test 계정은 별도 키)는 하루 한 건만 둔다. 읽기 없이 `create`를 시도하고
 * ALREADY_EXISTS는 "이미 있음"으로 받아 조용히 넘어간다(조회+쓰기보다 읽기 1회와 경합 창이 적다).
 */
export async function raiseOpsAlert(
  db: Db,
  clock: Clock,
  code: OpsAlertCode,
  accountKind: AccountKind,
  detail: string,
): Promise<RaiseOpsAlertResult> {
  if (!(OPS_ALERT_CODES as readonly string[]).includes(code)) {
    throw new UnknownOpsAlertCodeError(String(code));
  }
  const now = clock.now();
  const date = kstDate(now);
  const key = opsAlertKey(date, code, accountKind);
  // test 계정 경보는 S4~S6만 만든다(S7에서 상수를 끈다).
  if (accountKind === 'test' && !TEST_ALERTS_ENABLED) {
    return { key, created: false };
  }
  const doc = {
    date,
    code,
    account_kind: accountKind,
    detail: sanitizeOpsAlertDetail(detail),
    created_at: Timestamp.fromDate(now),
  };
  try {
    await createValidated(db, OpsAlertSchema, `ops_alerts/${key}`, doc);
    return { key, created: true };
  } catch (error) {
    if (error instanceof DocumentAlreadyExistsError) {
      return { key, created: false };
    }
    throw error;
  }
}
