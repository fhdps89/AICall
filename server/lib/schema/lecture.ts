import { z } from 'zod';
import {
  KstDateSchema,
  NonEmptyString,
  NonNegativeInt,
  NonNegativeNumber,
  Sha256Hex,
  TimestampSchema,
  UlidSchema,
} from './common.js';

// E-14 accounts/{uid}/lectures/{date}
export const QuizItemSchema = z
  .object({
    mistake_id: NonEmptyString,
    prompt_ko: NonEmptyString,
    expected_phrase: NonEmptyString,
  })
  .strict();

export const DailyLectureSchema = z
  .object({
    lecture_id: NonEmptyString,
    uid: NonEmptyString,
    date: KstDateSchema,
    version_no: z.number().int().min(1),
    mistake_ids: z.array(NonEmptyString),
    script_text: z.string(),
    audio_mime: z.literal('audio/mpeg'),
    audio_bitrate_kbps: z.literal(192),
    audio_sample_rate_hz: z.literal(44100),
    audio_bytes: NonNegativeInt,
    audio_sha256: Sha256Hex,
    audio_duration_sec: NonNegativeNumber,
    drive_file_id: NonEmptyString.nullable(),
    drive_path: NonEmptyString.nullable(),
    drive_uploaded_at: TimestampSchema.nullable(),
    drive_verified_at: TimestampSchema.nullable(),
    expires_at: TimestampSchema.nullable(),
    playable: z.boolean(),
    quiz_items: z.array(QuizItemSchema),
    delivered_at: TimestampSchema.nullable(),
    delivered_channel: z.enum(['web_push', 'app_push']).nullable(),
    delivery_skipped: z.literal('no_subscription').nullable(),
    opened_at: TimestampSchema.nullable(),
    played_at: TimestampSchema.nullable(),
    completed_at: TimestampSchema.nullable(),
    downloaded_at: TimestampSchema.nullable(),
    created_at: TimestampSchema,
  })
  .strict();

// E-16 lecture_jobs/{uid}_{date}
export const LectureJobSchema = z
  .object({
    job_id: NonEmptyString,
    uid: NonEmptyString,
    date: KstDateSchema,
    mistake_ids: z.array(NonEmptyString),
    status: z.enum(['pending', 'generating', 'ready', 'failed']),
    trigger: z.enum(['auto', 'manual_regen']),
    attempt_no: z.union([z.literal(1), z.literal(2)]),
    stage: z.enum(['script', 'quiz', 'tts', 'done']),
    lease_until: TimestampSchema.nullable(),
    lease_epoch: NonNegativeInt,
    script_text: z.string().nullable(),
    quiz_items: z.array(QuizItemSchema),
    stage_attempts: NonNegativeInt,
    upload_attempts: NonNegativeInt,
    next_retry_at: TimestampSchema.nullable(),
    last_error: z.string().nullable(),
    cost_usd: NonNegativeNumber,
    updated_at: TimestampSchema,
  })
  .strict();

// E-15 media_audit/{audit_id}
export const MediaAuditSchema = z
  .object({
    audit_id: UlidSchema,
    at: TimestampSchema,
    uid: NonEmptyString,
    kind: z.enum(['lecture', 'recording']),
    action: z.enum(['upload', 'verify', 'delete', 'expire', 'download_fail', 'preflight']),
    path: NonEmptyString,
    drive_file_id: NonEmptyString.nullable(),
    actor: NonEmptyString, // 'system' 또는 uid
    result: z.enum(['ok', 'fail']),
    error: z.string().nullable(),
    bytes: NonNegativeInt.nullable(),
  })
  .strict();
