import { z } from 'zod';
import {
  CurriculumIdSchema,
  NonEmptyString,
  NonNegativeInt,
  TimestampSchema,
  UlidSchema,
} from './common.js';

// E-04 accounts/{uid}/progress/{curriculum_id}
export const ProgressSchema = z
  .object({
    uid: NonEmptyString,
    curriculum_id: CurriculumIdSchema,
    completed_calls: NonNegativeInt,
    completed_lesson_count: NonNegativeInt,
    last_normal_call_at: TimestampSchema.nullable(),
    updated_at: TimestampSchema,
  })
  .strict();

export const MAX_CUSTOM_TOPICS = 3;
export const MAX_KEY_PHRASES = 5;
export const MINUTES_PER_DAY_MIN = 5;
export const MINUTES_PER_DAY_MAX = 10;

// E-05 accounts/{uid}/plan/{curriculum_id}
// key_phrases_en: 스펙 표기는 1~5개 [제안치]이나, §S1-2 엣지 케이스 목록이 빈 배열 수용을 요구해 0~5개로 받는다.
export const CustomTopicSchema = z
  .object({
    topic_id: UlidSchema,
    title_en: NonEmptyString,
    goal_en: z.string(),
    key_phrases_en: z.array(NonEmptyString).max(MAX_KEY_PHRASES),
    // -1은 유효 목록 맨 앞 삽입(curIdx = 0일 때 curIdx - 1).
    insert_after_index: z.number().int().min(-1),
    change_id: UlidSchema,
    added_at: TimestampSchema,
  })
  .strict();

export const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
// S5b-1 확정: 요일 → 수업 여부(일곱 키 모두 필수). 현행 planValidation.ts의 요일 키를 그대로 쓴다.
export const WeeklyPatternSchema = z
  .object({
    mon: z.boolean(),
    tue: z.boolean(),
    wed: z.boolean(),
    thu: z.boolean(),
    fri: z.boolean(),
    sat: z.boolean(),
    sun: z.boolean(),
  })
  .strict();

export const LessonsPerCallSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const MinutesPerDaySchema = z.number().int().min(MINUTES_PER_DAY_MIN).max(MINUTES_PER_DAY_MAX);
export const LessonTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'lesson_time must be HH:mm');

export const PlanSchema = z
  .object({
    uid: NonEmptyString,
    curriculum_id: CurriculumIdSchema,
    anchor_lesson_index: NonNegativeInt,
    anchor_completed_calls: NonNegativeInt,
    lessons_per_call: LessonsPerCallSchema,
    weekly_pattern: WeeklyPatternSchema.nullable(),
    minutes_per_day: MinutesPerDaySchema.nullable(),
    lesson_time: LessonTimeSchema.nullable(),
    custom_topics: z.array(CustomTopicSchema).max(MAX_CUSTOM_TOPICS),
    updated_at: TimestampSchema,
  })
  .strict();

// E-06 accounts/{uid}/plan_changes/{change_id}
export const PlanIntentSchema = z.enum(['postpone', 'pull_forward', 'set_lesson', 'set_pace', 'undo', 'add_topic']);

export const PlanChangeSchema = z
  .object({
    change_id: UlidSchema,
    uid: NonEmptyString,
    curriculum_id: CurriculumIdSchema,
    intent: PlanIntentSchema,
    status: z.enum(['proposed', 'approved', 'rejected', 'reverted']),
    before: PlanSchema.partial(),
    after: PlanSchema.partial(),
    summary_ko: z.string(),
    coach_session_id: NonEmptyString,
    proposed_at: TimestampSchema,
    decided_at: TimestampSchema.nullable(),
    reverted_at: TimestampSchema.nullable(),
  })
  .strict();

// E-07 accounts/{uid}/coach_memories/{memory_id}
export const CoachMemorySchema = z
  .object({
    memory_id: UlidSchema,
    uid: NonEmptyString,
    kind: z.enum(['constraint', 'preference', 'weakness']),
    content: z.string(),
    created_at: TimestampSchema,
  })
  .strict();

// E-08 accounts/{uid}/coach_messages/{message_id}
export const CoachMessageSchema = z
  .object({
    message_id: UlidSchema,
    uid: NonEmptyString,
    coach_session_id: NonEmptyString,
    role: z.enum(['user', 'coach']),
    text: z.string(),
    change_id: UlidSchema.nullable(),
    created_at: TimestampSchema,
  })
  .strict();
