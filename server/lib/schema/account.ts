import { z } from 'zod';
import {
  AccountKindSchema,
  CurriculumIdSchema,
  KstDateSchema,
  NonEmptyString,
  TimestampSchema,
} from './common.js';

// E-01 accounts/{uid}
export const AccountSchema = z
  .object({
    uid: NonEmptyString,
    kind: AccountKindSchema,
    email: z.string().email(),
    created_at: TimestampSchema,
    timezone: NonEmptyString,
    recording_consent_at: TimestampSchema.nullable(),
    recording_consent_version: NonEmptyString.nullable(),
    active_curriculum: CurriculumIdSchema,
    active_curriculum_changed_at: TimestampSchema,
    last_seen_date: KstDateSchema,
    status: z.enum(['active', 'disabled']),
  })
  .strict();

// E-02 beta_invites/{email_lower}
export const BetaInviteSchema = z
  .object({
    email_lower: z
      .string()
      .email()
      .refine((value) => value === value.toLowerCase(), 'email_lower must be lowercase'),
    created_at: TimestampSchema,
  })
  .strict();

// E-03 accounts/{uid}/push_subs/{sha256(endpoint)}
export const PushSubscriptionSchema = z
  .object({
    endpoint: NonEmptyString,
    p256dh: NonEmptyString,
    auth: NonEmptyString,
    ua: z.string(),
    created_at: TimestampSchema,
    last_ok_at: TimestampSchema.nullable(),
    status: z.enum(['active', 'gone']),
  })
  .strict();
