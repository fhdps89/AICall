import { z } from 'zod';
import { KstDateSchema, NonEmptyString, NonNegativeInt, TimestampSchema, UlidSchema } from './common.js';

// E-13 accounts/{uid}/mistakes/{mistake_id}
export const MistakeCategorySchema = z.enum(['grammar', 'blocked', 'korean_fallback', 'too_simple']);
export const MistakeStatusSchema = z.enum(['due_lecture', 'due_call', 'graduated', 'dismissed']);
export const MistakeEventTriggerSchema = z.enum([
  'review_new',
  'review_repeat',
  'review_promote',
  'lecture_ready',
  'retrieval_stage1_pass',
  'retrieval_stage2_hint',
  'retrieval_fail',
  'user_dismiss',
  'user_edit',
]);

export const MAX_RECENT_EVENTS = 20;

export const MistakeEventSchema = z
  .object({
    at: TimestampSchema,
    call_id: UlidSchema.nullable(),
    from: MistakeStatusSchema.nullable(),
    to: MistakeStatusSchema,
    trigger: MistakeEventTriggerSchema,
  })
  .strict();

export const MistakeSchema = z
  .object({
    mistake_id: UlidSchema,
    uid: NonEmptyString,
    category: MistakeCategorySchema,
    user_phrase: NonEmptyString,
    natural_phrase: NonEmptyString,
    reason_ko: z.string(),
    origin: z.enum(['normal_call', 'interrupted']),
    status: MistakeStatusSchema,
    unaided_retry: z.boolean(),
    repeat_count: NonNegativeInt,
    source_call_id: UlidSchema,
    last_tested_call_id: UlidSchema.nullable(),
    last_tested_at: TimestampSchema.nullable(),
    last_recurred_at: TimestampSchema.nullable(),
    graduated_at: TimestampSchema.nullable(),
    last_lecture_date: KstDateSchema.nullable(),
    recent_events: z.array(MistakeEventSchema).max(MAX_RECENT_EVENTS),
    created_at: TimestampSchema,
    updated_at: TimestampSchema,
  })
  .strict();
