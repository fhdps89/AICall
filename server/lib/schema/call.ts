import { z } from 'zod';
import {
  AccountKindSchema,
  CurriculumIdSchema,
  NonEmptyString,
  NonNegativeInt,
  NonNegativeNumber,
  Sha256Hex,
  TimestampSchema,
  UlidSchema,
} from './common.js';

// E-09 accounts/{uid}/calls/{call_id}
export const CallStatusSchema = z.enum([
  'created',
  'connecting',
  'live',
  'ended',
  'ended_interrupted',
  'failed',
  'reviewed',
]);
export const EndReasonSchema = z.enum([
  'user_hangup',
  'limit_reached',
  'network_drop',
  'server_restart',
  'engine_error',
  'instruction_missing',
  'reconnect_exhausted',
]);
export const RetrievalOutcomeSchema = z.enum(['self_correct', 'hinted_correct', 'failed', 'not_elicited']);

export const RetrievalResultSchema = z
  .object({
    mistake_id: NonEmptyString,
    stage: z.union([z.literal(1), z.literal(2)]).nullable(),
    outcome: RetrievalOutcomeSchema,
    evidence: z.string(),
  })
  .strict();

export const CallSessionSchema = z
  .object({
    call_id: UlidSchema,
    uid: NonEmptyString,
    account_kind: AccountKindSchema,
    curriculum_id: CurriculumIdSchema,
    engine_name: NonEmptyString,
    instruction_hash: NonEmptyString,
    instruction_tokens: NonNegativeInt,
    status: CallStatusSchema,
    end_reason: EndReasonSchema.nullable(),
    started_at: TimestampSchema,
    ended_at: TimestampSchema.nullable(),
    last_heartbeat_at: TimestampSchema.nullable(),
    duration_sec: NonNegativeInt.nullable(),
    t_first_audio_ms: NonNegativeNumber.nullable(),
    retrieval_targets: z.array(NonEmptyString),
    live_cost_usd: NonNegativeNumber,
    qualified: z.boolean().nullable(),
    user_turns: NonNegativeInt.nullable(),
    retrieval_missed: z.boolean(),
    retrieval_results: z.array(RetrievalResultSchema),
    review_cost_usd: NonNegativeNumber.nullable(),
    cost_usd: NonNegativeNumber.nullable(),
    created_at: TimestampSchema,
  })
  .strict();

// E-10 accounts/{uid}/calls/{call_id}/transcript/main
export const TranscriptTurnSchema = z
  .object({
    seq: NonNegativeInt,
    speaker: z.enum(['user', 'ai', 'system_nudge']),
    source: z.enum(['verbatim_stt', 'live_output', 'server']),
    text: z.string(),
    offset_ms: NonNegativeNumber,
    pause_ms: NonNegativeNumber,
  })
  .strict();

export const TranscriptSchema = z
  .object({
    call_id: UlidSchema,
    source: z.enum(['verbatim_stt', 'live_fallback']),
    turns: z.array(TranscriptTurnSchema),
    created_at: TimestampSchema,
  })
  .strict();

// E-11 accounts/{uid}/asked_phrases/{id}
export const AskedPhraseSchema = z
  .object({
    id: UlidSchema,
    korean_text: NonEmptyString,
    english_phrase: NonEmptyString,
    call_id: UlidSchema,
    created_at: TimestampSchema,
  })
  .strict();

// E-12 accounts/{uid}/calls/{call_id}/recording/main
export const CallRecordingSchema = z
  .object({
    call_id: UlidSchema,
    audio_mime: z.literal('audio/mpeg'),
    audio_bitrate_kbps: z.literal(192),
    audio_sample_rate_hz: z.literal(44100),
    audio_bytes: NonNegativeInt,
    audio_sha256: Sha256Hex,
    duration_sec: NonNegativeNumber,
    tracks: z.enum(['mixed', 'user_only']),
    upload_status: z.enum(['upload_pending', 'verified', 'upload_failed']),
    upload_attempts: NonNegativeInt,
    next_retry_at: TimestampSchema.nullable(),
    drive_file_id: NonEmptyString.nullable(),
    drive_path: NonEmptyString.nullable(),
    drive_uploaded_at: TimestampSchema.nullable(),
    expires_at: TimestampSchema.nullable(),
    created_at: TimestampSchema,
  })
  .strict();
