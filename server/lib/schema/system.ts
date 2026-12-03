import { z } from 'zod';
import {
  AccountKindSchema,
  KstDateSchema,
  NonEmptyString,
  NonNegativeInt,
  NonNegativeNumber,
  OpsAlertCodeSchema,
  TimestampSchema,
} from './common.js';

// E-17 system_state/main
export const SystemStateSchema = z
  .object({
    last_internal_run_at: TimestampSchema.nullable(),
    maintenance: z.boolean(),
    updated_at: TimestampSchema,
  })
  .strict();

// E-18 system_state/drive
export const DriveStateSchema = z
  .object({
    root_id: NonEmptyString,
    lectures_id: NonEmptyString,
    recordings_id: NonEmptyString,
    user_folders: z.record(
      z
        .object({
          lectures_id: NonEmptyString,
          recordings_id: NonEmptyString,
        })
        .strict(),
    ),
    updated_at: TimestampSchema,
  })
  .strict();

// E-19 usage_daily/{uid}_{date}
export const UsageDailySchema = z
  .object({
    uid: NonEmptyString,
    date: KstDateSchema,
    account_kind: AccountKindSchema,
    call_sec_used: NonNegativeNumber,
    call_sec_refunded: NonNegativeNumber,
    call_starts: NonNegativeInt,
    lecture_success: NonNegativeInt,
    tts_sec_success: NonNegativeNumber,
    tts_sec_failed: NonNegativeNumber,
    coach_msgs: NonNegativeInt,
    coach_cost_usd: NonNegativeNumber,
    cap_429_count: NonNegativeInt,
    updated_at: TimestampSchema,
  })
  .strict();

export const OPS_ALERT_DETAIL_MAX = 200;
const EMAIL_LIKE = /[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/;

// E-20 ops_alerts/{date}_{code} (test 계정은 {date}_TEST_{code})
// detail에는 uid 해시 앞 8자·건수·사유 코드만 쓴다. 이메일 모양 문자열은 스키마 단계에서도 거부한다.
export const OpsAlertSchema = z
  .object({
    date: KstDateSchema,
    code: OpsAlertCodeSchema,
    account_kind: AccountKindSchema,
    detail: z
      .string()
      // 코드 포인트 기준(sanitizeOpsAlertDetail과 같은 단위). z.string().max()는 UTF-16 단위라 쓰지 않는다.
      .refine((value) => Array.from(value).length <= OPS_ALERT_DETAIL_MAX, `detail must be at most ${OPS_ALERT_DETAIL_MAX} characters`)
      .refine((value) => !EMAIL_LIKE.test(value), 'detail must not contain an email-like string'),
    created_at: TimestampSchema,
  })
  .strict();
