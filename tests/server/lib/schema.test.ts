import { Timestamp } from 'firebase-admin/firestore';
import type { ZodTypeAny } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import {
  DocumentAlreadyExistsError,
  DocumentNotFoundError,
  SchemaValidationError,
  createValidated,
  setValidated,
  txCreateValidated,
  txUpdateValidated,
  updateValidated,
} from '../../../server/lib/firestore.js';
import { InMemoryDb } from '../../../server/lib/inMemoryDb.js';
import { isUlid } from '../../../server/lib/ulid.js';
import * as S from '../../../server/lib/schema/index.js';
import { OPS_ALERT_CODES } from '../../../shared/types/common.js';

const ts = Timestamp.fromDate(new Date('2026-12-03T00:00:00.000Z'));
const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01BX5ZZKBKACTAV9WEVGEMMVRY';
const ULID_C = '01H8XGJWBWBAQ4Z8H2K7RT3N6D';
const SHA = 'a'.repeat(64);

type Doc = Record<string, unknown>;

const quizItem = { mistake_id: ULID_A, prompt_ko: '체크인하고 싶어요', expected_phrase: "I'd like to check in" };
const customTopic = {
  topic_id: ULID_A,
  title_en: 'Topic',
  goal_en: 'Goal',
  key_phrases_en: ['one'],
  insert_after_index: 0,
  change_id: ULID_B,
  added_at: ts,
};
const plan = {
  uid: 'u1',
  curriculum_id: 'us_travel',
  anchor_lesson_index: 0,
  anchor_completed_calls: 0,
  lessons_per_call: 1,
  weekly_pattern: null,
  minutes_per_day: null,
  lesson_time: null,
  custom_topics: [],
  updated_at: ts,
};
const retrieval = { mistake_id: ULID_A, stage: 1, outcome: 'self_correct', evidence: 'said it unaided' };
const turn = { seq: 0, speaker: 'user', source: 'verbatim_stt', text: 'hello', offset_ms: 0, pause_ms: 0 };

interface Case {
  name: string;
  schema: ZodTypeAny;
  path: string;
  valid: () => Doc;
  /** 닫힌 열거·리터럴 필드와 범위 밖 값. */
  outOfRange: Array<[string, unknown]>;
  /** 필드 단위 "아무 값이나 받는" 예외(형식 미정). */
  anyValue?: string[];
}

const CASES: Case[] = [
  {
    name: 'E-01 Account',
    schema: S.AccountSchema,
    path: 'accounts/u1',
    valid: () => ({
      uid: 'u1', kind: 'real', email: 'a@example.test', created_at: ts, timezone: 'Asia/Seoul',
      recording_consent_at: null, recording_consent_version: null, active_curriculum: 'us_travel',
      active_curriculum_changed_at: ts, last_seen_date: '2026-12-03', status: 'active',
    }),
    outOfRange: [['kind', 'admin'], ['active_curriculum', 'toeic'], ['status', 'deleted'], ['last_seen_date', '2026-02-30'], ['email', 'not-an-email']],
  },
  {
    name: 'E-02 BetaInvite',
    schema: S.BetaInviteSchema,
    path: 'beta_invites/a@example.test',
    valid: () => ({ email_lower: 'a@example.test', created_at: ts }),
    outOfRange: [['email_lower', 'A@Example.test']],
  },
  {
    name: 'E-03 PushSubscription',
    schema: S.PushSubscriptionSchema,
    path: 'accounts/u1/push_subs/x',
    valid: () => ({ endpoint: 'https://push.example.test/1', p256dh: 'k', auth: 'a', ua: 'ua', created_at: ts, last_ok_at: null, status: 'active' }),
    outOfRange: [['status', 'expired']],
  },
  {
    name: 'E-04 Progress',
    schema: S.ProgressSchema,
    path: 'accounts/u1/progress/us_travel',
    valid: () => ({ uid: 'u1', curriculum_id: 'us_travel', completed_calls: 0, completed_lesson_count: 0, last_normal_call_at: null, updated_at: ts }),
    outOfRange: [['curriculum_id', 'ielts'], ['completed_calls', -1], ['completed_lesson_count', 1.5]],
  },
  {
    name: 'E-05 CustomTopic',
    schema: S.CustomTopicSchema,
    path: 'x/custom_topic',
    valid: () => ({ ...customTopic }),
    outOfRange: [['topic_id', 'not-a-ulid'], ['key_phrases_en', ['1', '2', '3', '4', '5', '6']], ['insert_after_index', -2]],
  },
  {
    name: 'E-05 Plan',
    schema: S.PlanSchema,
    path: 'accounts/u1/plan/us_travel',
    valid: () => ({ ...plan }),
    outOfRange: [
      ['curriculum_id', 'ielts'], ['lessons_per_call', 4], ['lessons_per_call', 0], ['minutes_per_day', 4], ['minutes_per_day', 11],
      ['minutes_per_day', 7.5], ['lesson_time', '25:00'], ['custom_topics', [customTopic, customTopic, customTopic, customTopic]],
      ['anchor_lesson_index', -1],
      // S5b-1: weekly_pattern은 요일 7개 → boolean(현행 트랙 id 배열 형식과 빠진 요일은 거부).
      ['weekly_pattern', { mon: ['travel'] }],
      ['weekly_pattern', { mon: true, tue: true, wed: true, thu: true, fri: true, sat: true }],
      ['weekly_pattern', { mon: true, tue: true, wed: true, thu: true, fri: true, sat: true, sun: false, holiday: true }],
    ],
  },
  {
    name: 'E-06 PlanChange',
    schema: S.PlanChangeSchema,
    path: 'accounts/u1/plan_changes/c',
    valid: () => ({
      change_id: ULID_A, uid: 'u1', curriculum_id: 'us_travel', intent: 'set_pace', status: 'proposed',
      before: { lessons_per_call: 1 }, after: { lessons_per_call: 2 }, summary_ko: '속도 변경', coach_session_id: 's1',
      proposed_at: ts, decided_at: null, reverted_at: null,
    }),
    outOfRange: [['intent', 'teleport'], ['status', 'pending'], ['after', { lessons_per_call: 9 }], ['after', { not_a_plan_field: 1 }]],
  },
  {
    name: 'E-07 CoachMemory',
    schema: S.CoachMemorySchema,
    path: 'accounts/u1/coach_memories/m',
    valid: () => ({ memory_id: ULID_A, uid: 'u1', kind: 'constraint', content: 'weekdays only', created_at: ts }),
    outOfRange: [['kind', 'mood'], ['memory_id', 'short']],
  },
  {
    name: 'E-08 CoachMessage',
    schema: S.CoachMessageSchema,
    path: 'accounts/u1/coach_messages/m',
    valid: () => ({ message_id: ULID_A, uid: 'u1', coach_session_id: 's1', role: 'coach', text: 'hi', change_id: null, created_at: ts }),
    outOfRange: [['role', 'system'], ['change_id', 'nope']],
  },
  {
    name: 'RetrievalResult',
    schema: S.RetrievalResultSchema,
    path: 'x/retrieval',
    valid: () => ({ ...retrieval }),
    outOfRange: [['stage', 3], ['outcome', 'maybe']],
  },
  {
    name: 'E-09 CallSession',
    schema: S.CallSessionSchema,
    path: 'accounts/u1/calls/c',
    valid: () => ({
      call_id: ULID_A, uid: 'u1', account_kind: 'real', curriculum_id: 'us_travel', engine_name: 'live', instruction_hash: 'h',
      instruction_tokens: 10, status: 'created', end_reason: null, started_at: ts, ended_at: null, last_heartbeat_at: null,
      duration_sec: null, t_first_audio_ms: null, retrieval_targets: [], live_cost_usd: 0, qualified: null, user_turns: null,
      retrieval_missed: false, retrieval_results: [retrieval], review_cost_usd: null, cost_usd: null, created_at: ts,
    }),
    outOfRange: [['status', 'done'], ['end_reason', 'hangup'], ['account_kind', 'guest'], ['duration_sec', -5], ['live_cost_usd', -0.1], ['call_id', 'abc']],
  },
  {
    name: 'TranscriptTurn',
    schema: S.TranscriptTurnSchema,
    path: 'x/turn',
    valid: () => ({ ...turn }),
    outOfRange: [['speaker', 'bot'], ['source', 'mic'], ['seq', -1]],
  },
  {
    name: 'E-10 Transcript',
    schema: S.TranscriptSchema,
    path: 'accounts/u1/calls/c/transcript/main',
    valid: () => ({ call_id: ULID_A, source: 'verbatim_stt', turns: [turn], created_at: ts }),
    outOfRange: [['source', 'live_output'], ['turns', [{ ...turn, speaker: 'bot' }]]],
  },
  {
    name: 'E-11 AskedPhrase',
    schema: S.AskedPhraseSchema,
    path: 'accounts/u1/asked_phrases/a',
    valid: () => ({ id: ULID_A, korean_text: '열쇠를 잃어버렸어요', english_phrase: 'I lost my room key', call_id: ULID_B, created_at: ts }),
    outOfRange: [['id', 'x'], ['call_id', 'x']],
  },
  {
    name: 'E-12 CallRecording',
    schema: S.CallRecordingSchema,
    path: 'accounts/u1/calls/c/recording/main',
    valid: () => ({
      call_id: ULID_A, audio_mime: 'audio/mpeg', audio_bitrate_kbps: 192, audio_sample_rate_hz: 44100, audio_bytes: 1000,
      audio_sha256: SHA, duration_sec: 61.5, tracks: 'mixed', upload_status: 'upload_pending', upload_attempts: 0,
      next_retry_at: null, drive_file_id: null, drive_path: null, drive_uploaded_at: null, expires_at: null, created_at: ts,
    }),
    outOfRange: [['audio_mime', 'audio/wav'], ['audio_bitrate_kbps', 128], ['audio_sample_rate_hz', 48000], ['tracks', 'ai_only'], ['upload_status', 'done'], ['audio_sha256', 'zz']],
  },
  {
    name: 'MistakeEvent',
    schema: S.MistakeEventSchema,
    path: 'x/mistake_event',
    valid: () => ({ at: ts, call_id: null, from: null, to: 'due_lecture', trigger: 'review_new' }),
    outOfRange: [['to', 'lost'], ['from', 'lost'], ['trigger', 'whim']],
  },
  {
    name: 'E-13 Mistake',
    schema: S.MistakeSchema,
    path: 'accounts/u1/mistakes/m',
    valid: () => ({
      mistake_id: ULID_A, uid: 'u1', category: 'grammar', user_phrase: 'I go hotel', natural_phrase: 'I am going to the hotel',
      reason_ko: '전치사', origin: 'normal_call', status: 'due_lecture', unaided_retry: false, repeat_count: 0,
      source_call_id: ULID_B, last_tested_call_id: null, last_tested_at: null, last_recurred_at: null, graduated_at: null,
      last_lecture_date: null, recent_events: [], created_at: ts, updated_at: ts,
    }),
    outOfRange: [['category', 'spelling'], ['origin', 'web'], ['status', 'lost'], ['last_lecture_date', '2026-13-01'],
      ['recent_events', Array.from({ length: 21 }, () => ({ at: ts, call_id: null, from: null, to: 'due_lecture', trigger: 'review_new' }))]],
  },
  {
    name: 'QuizItem',
    schema: S.QuizItemSchema,
    path: 'x/quiz',
    valid: () => ({ ...quizItem }),
    outOfRange: [['prompt_ko', '']],
  },
  {
    name: 'E-14 DailyLecture',
    schema: S.DailyLectureSchema,
    path: 'accounts/u1/lectures/2026-12-03',
    valid: () => ({
      lecture_id: 'l1', uid: 'u1', date: '2026-12-03', version_no: 1, mistake_ids: [ULID_A], script_text: 'script',
      audio_mime: 'audio/mpeg', audio_bitrate_kbps: 192, audio_sample_rate_hz: 44100, audio_bytes: 10, audio_sha256: SHA,
      audio_duration_sec: 30, drive_file_id: null, drive_path: null, drive_uploaded_at: null, drive_verified_at: null,
      expires_at: null, playable: false, quiz_items: [quizItem], delivered_at: null, delivered_channel: null,
      delivery_skipped: null, opened_at: null, played_at: null, completed_at: null, downloaded_at: null, created_at: ts,
    }),
    outOfRange: [['audio_mime', 'audio/mp4'], ['audio_bitrate_kbps', 256], ['delivered_channel', 'sms'], ['delivery_skipped', 'unsubscribed'], ['date', '2026-02-30'], ['version_no', 0]],
  },
  {
    name: 'E-15 MediaAudit',
    schema: S.MediaAuditSchema,
    path: 'media_audit/a',
    valid: () => ({ audit_id: ULID_A, at: ts, uid: 'u1', kind: 'lecture', action: 'upload', path: 'lectures/u1/x.mp3', drive_file_id: null, actor: 'system', result: 'ok', error: null, bytes: 10 }),
    outOfRange: [['kind', 'video'], ['action', 'rename'], ['result', 'maybe'], ['bytes', -1]],
  },
  {
    name: 'E-16 LectureJob',
    schema: S.LectureJobSchema,
    path: 'lecture_jobs/u1_2026-12-03',
    valid: () => ({
      job_id: 'u1_2026-12-03', uid: 'u1', date: '2026-12-03', mistake_ids: [ULID_A], status: 'pending', trigger: 'auto',
      attempt_no: 1, stage: 'script', lease_until: null, lease_epoch: 0, script_text: null, quiz_items: [], stage_attempts: 0,
      upload_attempts: 0, next_retry_at: null, last_error: null, cost_usd: 0, updated_at: ts,
    }),
    outOfRange: [['status', 'queued'], ['trigger', 'cron'], ['attempt_no', 3], ['stage', 'upload'], ['lease_epoch', -1]],
  },
  {
    name: 'E-17 SystemState',
    schema: S.SystemStateSchema,
    path: 'system_state/main',
    valid: () => ({ last_internal_run_at: null, maintenance: false, updated_at: ts }),
    outOfRange: [],
  },
  {
    name: 'E-18 DriveState',
    schema: S.DriveStateSchema,
    path: 'system_state/drive',
    valid: () => ({ root_id: 'r', lectures_id: 'l', recordings_id: 'rc', user_folders: { u1: { lectures_id: 'l1', recordings_id: 'r1' } }, updated_at: ts }),
    outOfRange: [['user_folders', { u1: { lectures_id: 'l1' } }]],
  },
  {
    name: 'E-19 UsageDaily',
    schema: S.UsageDailySchema,
    path: 'usage_daily/u1_2026-12-03',
    valid: () => ({
      uid: 'u1', date: '2026-12-03', account_kind: 'real', call_sec_used: 0, call_sec_refunded: 0, call_starts: 0, lecture_success: 0,
      tts_sec_success: 0, tts_sec_failed: 0, coach_msgs: 0, coach_cost_usd: 0, cap_429_count: 0, updated_at: ts,
    }),
    outOfRange: [['account_kind', 'guest'], ['call_starts', -1], ['date', '2026-00-10'], ['call_starts', 1.2]],
  },
  {
    name: 'E-20 OpsAlert',
    schema: S.OpsAlertSchema,
    path: 'ops_alerts/2026-12-03_QUOTA_90',
    valid: () => ({ date: '2026-12-03', code: 'QUOTA_90', account_kind: 'real', detail: 'usage 90%', created_at: ts }),
    outOfRange: [['code', 'SOMETHING_NEW'], ['account_kind', 'guest'], ['detail', 'x'.repeat(201)], ['detail', 'contact kim@example.com']],
  },
];

const WRONG_TYPE = { __wrong: true };

describe('Zod strict schemas (S1-2 criterion 1)', () => {
  for (const testCase of CASES) {
    describe(testCase.name, () => {
      it('accepts a valid sample and writes it once', async () => {
        const db = new InMemoryDb();
        await createValidated(db, testCase.schema, testCase.path, testCase.valid());
        expect(db.writes).toHaveLength(1);
        expect(db.writes[0]?.path).toBe(testCase.path);
      });

      it('rejects an unknown extra key (strict) with zero writes', async () => {
        const db = new InMemoryDb();
        await expect(
          createValidated(db, testCase.schema, testCase.path, { ...testCase.valid(), surprise: 1 }),
        ).rejects.toBeInstanceOf(SchemaValidationError);
        expect(db.writes).toHaveLength(0);
      });

      it('rejects every missing required field with zero writes', async () => {
        const db = new InMemoryDb();
        for (const key of Object.keys(testCase.valid())) {
          const sample = testCase.valid();
          delete sample[key];
          await expect(createValidated(db, testCase.schema, testCase.path, sample), `missing ${key}`).rejects.toBeInstanceOf(
            SchemaValidationError,
          );
        }
        expect(db.writes).toHaveLength(0);
        expect(db.paths()).toEqual([]);
      });

      it('rejects a wrong-typed value in every field with zero writes', async () => {
        const db = new InMemoryDb();
        for (const key of Object.keys(testCase.valid())) {
          if (testCase.anyValue?.includes(key)) {
            continue;
          }
          await expect(
            createValidated(db, testCase.schema, testCase.path, { ...testCase.valid(), [key]: WRONG_TYPE }),
            `wrong type ${key}`,
          ).rejects.toBeInstanceOf(SchemaValidationError);
        }
        expect(db.writes).toHaveLength(0);
      });

      it('rejects out-of-range and non-enum values with zero writes', async () => {
        const db = new InMemoryDb();
        for (const [key, value] of testCase.outOfRange) {
          await expect(
            createValidated(db, testCase.schema, testCase.path, { ...testCase.valid(), [key]: value }),
            `${key}=${JSON.stringify(value)}`,
          ).rejects.toBeInstanceOf(SchemaValidationError);
        }
        expect(db.writes).toHaveLength(0);
      });
    });
  }

  it('covers E-01 through E-20', () => {
    const labels = CASES.map((testCase) => /^E-(\d\d)/.exec(testCase.name)?.[1]).filter(Boolean);
    expect(new Set(labels).size).toBe(20);
  });
});

describe('Timestamp fields', () => {
  it('rejects a plain Date and an ISO string where a Timestamp is required', async () => {
    const db = new InMemoryDb();
    const account = CASES[0]!.valid();
    await expect(createValidated(db, S.AccountSchema, 'accounts/u1', { ...account, created_at: new Date() })).rejects.toBeInstanceOf(SchemaValidationError);
    await expect(createValidated(db, S.AccountSchema, 'accounts/u1', { ...account, created_at: '2026-12-03T00:00:00Z' })).rejects.toBeInstanceOf(SchemaValidationError);
    expect(db.writes).toHaveLength(0);
  });

  it('accepts null only on nullable timestamp fields', async () => {
    const db = new InMemoryDb();
    const account = CASES[0]!.valid();
    await expect(createValidated(db, S.AccountSchema, 'accounts/u1', { ...account, created_at: null })).rejects.toBeInstanceOf(SchemaValidationError);
    await createValidated(db, S.AccountSchema, 'accounts/u1', { ...account, recording_consent_at: null });
    expect(db.writes).toHaveLength(1);
  });
});

describe('Plan edge cases', () => {
  it('accepts null or 5..10 for minutes_per_day and 1..3 for lessons_per_call', () => {
    for (const minutes of [null, 5, 6, 10]) {
      expect(S.PlanSchema.safeParse({ ...plan, minutes_per_day: minutes }).success, String(minutes)).toBe(true);
    }
    for (const pace of [1, 2, 3]) {
      expect(S.PlanSchema.safeParse({ ...plan, lessons_per_call: pace }).success, String(pace)).toBe(true);
    }
  });

  it('allows exactly three custom topics, insert_after_index >= -1, and an empty key_phrases_en', () => {
    const three = [customTopic, { ...customTopic, topic_id: ULID_B }, { ...customTopic, topic_id: ULID_C }];
    expect(S.PlanSchema.safeParse({ ...plan, custom_topics: three }).success).toBe(true);
    expect(S.CustomTopicSchema.safeParse({ ...customTopic, insert_after_index: -1 }).success).toBe(true);
    expect(S.CustomTopicSchema.safeParse({ ...customTopic, insert_after_index: 1.5 }).success).toBe(false);
    expect(S.CustomTopicSchema.safeParse({ ...customTopic, key_phrases_en: [] }).success).toBe(true);
    expect(S.CustomTopicSchema.safeParse({ ...customTopic, key_phrases_en: ['1', '2', '3', '4', '5'] }).success).toBe(true);
  });

  it('is per curriculum: the plan and progress doc ids are the curriculum id', () => {
    expect(S.PlanSchema.safeParse({ ...plan, curriculum_id: 'opic' }).success).toBe(true);
    expect(S.PlanSchema.safeParse({ ...plan, curriculum_id: undefined }).success).toBe(false);
  });
});

describe('ULID and KstDate primitives', () => {
  it('accepts a 26-char Crockford ULID and rejects look-alikes', () => {
    expect(isUlid(ULID_A)).toBe(true);
    for (const bad of ['', ULID_A.slice(1), `${ULID_A}0`, ULID_A.toLowerCase(), `I${ULID_A.slice(1)}`, `U${ULID_A.slice(1)}`]) {
      expect(S.UlidSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('checks KstDate shape and that the date exists', () => {
    for (const ok of ['2026-12-03', '2028-02-29']) {
      expect(S.KstDateSchema.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ['2026-12-3', '2026/12/03', '2027-02-29', '2026-04-31', '2026-13-01', '2026-00-01', '20261203']) {
      expect(S.KstDateSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('keeps the closed set of 14 ops alert codes', () => {
    expect(OPS_ALERT_CODES).toHaveLength(14);
    for (const code of OPS_ALERT_CODES) {
      expect(S.OpsAlertCodeSchema.safeParse(code).success).toBe(true);
    }
  });
});

describe('validated write helpers', () => {
  it('setValidated and updateValidated validate before touching the db', async () => {
    const db = new InMemoryDb();
    const sample = CASES.find((c) => c.name === 'E-17 SystemState')!;
    await expect(setValidated(db, sample.schema, sample.path, { maintenance: 'yes' })).rejects.toBeInstanceOf(SchemaValidationError);
    expect(db.writes).toHaveLength(0);

    await setValidated(db, sample.schema, sample.path, sample.valid());
    db.resetWrites();
    await expect(updateValidated(db, S.SystemStateSchema, sample.path, { maintenance: 'yes' })).rejects.toBeInstanceOf(SchemaValidationError);
    await expect(updateValidated(db, S.SystemStateSchema, sample.path, { unknown_field: 1 })).rejects.toBeInstanceOf(SchemaValidationError);
    expect(db.writes).toHaveLength(0);

    await updateValidated(db, S.SystemStateSchema, sample.path, { maintenance: true });
    expect(db.writes).toHaveLength(1);
    expect(db.peek(sample.path)?.maintenance).toBe(true);
  });

  it('keeps invalid values out of the error message', async () => {
    const db = new InMemoryDb();
    const sample = CASES[0]!;
    const error = await createValidated(db, sample.schema, sample.path, { ...sample.valid(), email: 'secret.person at example' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SchemaValidationError);
    expect((error as Error).message).not.toContain('secret.person');
  });

  it('keeps rejected values out of message and stored issues (enum field)', async () => {
    const db = new InMemoryDb();
    const email = 'jane.doe@example.com';
    const accountSample = CASES[0]!;
    for (const error of [
      await createValidated(db, accountSample.schema, accountSample.path, { ...accountSample.valid(), status: email }).catch((e: unknown) => e),
      await createValidated(db, accountSample.schema, accountSample.path, { ...accountSample.valid(), kind: email }).catch((e: unknown) => e),
      await updateValidated(db, S.AccountSchema, accountSample.path, { kind: email }).catch((e: unknown) => e),
    ]) {
      expect(error).toBeInstanceOf(SchemaValidationError);
      const typed = error as SchemaValidationError;
      expect(typed.message).not.toContain(email);
      expect(typed.message).not.toContain('jane');
      expect(typed.message).not.toContain('received');
      expect(JSON.stringify(typed.issues)).not.toContain('jane');
      expect(JSON.stringify(typed.issues)).not.toContain('received');
      expect(typed.issues.length).toBeGreaterThan(0);
      for (const issue of typed.issues) {
        expect(Object.keys(issue).sort()).toEqual(['code', 'path']);
      }
    }
  });

  it('keeps the document path out of error messages but on the path property', async () => {
    const db = new InMemoryDb();
    await db.create('a/secret-doc', {});
    const exists = await db.create('a/secret-doc', {}).catch((e: unknown) => e);
    const missing = await db.update('a/other-doc', { v: 1 }).catch((e: unknown) => e);
    expect(exists).toBeInstanceOf(DocumentAlreadyExistsError);
    expect(missing).toBeInstanceOf(DocumentNotFoundError);
    expect((exists as DocumentAlreadyExistsError).path).toBe('a/secret-doc');
    expect((exists as Error).message).toBe('document already exists');
    expect((missing as DocumentNotFoundError).path).toBe('a/other-doc');
    expect((missing as Error).message).toBe('document not found');

    const sample = CASES[0]!;
    const invalid = await createValidated(db, sample.schema, sample.path, { nope: 1 }).catch((e: unknown) => e);
    expect(invalid).toBeInstanceOf(SchemaValidationError);
    expect((invalid as SchemaValidationError).path).toBe(sample.path);
    expect((invalid as Error).message).not.toContain(sample.path);
  });

  it('rejects an empty patch before any db call', async () => {
    const db = new InMemoryDb();
    const sample = CASES.find((c) => c.name === 'E-17 SystemState')!;
    await setValidated(db, sample.schema, sample.path, sample.valid());
    db.resetWrites();
    const spy = vi.spyOn(db, 'update');
    await expect(updateValidated(db, S.SystemStateSchema, sample.path, {})).rejects.toBeInstanceOf(SchemaValidationError);
    expect(spy).not.toHaveBeenCalled();
    expect(db.writes).toHaveLength(0);

    const tx = { get: vi.fn(), countWhere: vi.fn(), create: vi.fn(), set: vi.fn(), update: vi.fn() };
    expect(() => txUpdateValidated(tx, S.SystemStateSchema, sample.path, {})).toThrow(SchemaValidationError);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('transaction helper validates before tx.create and a failed commit applies nothing', async () => {
    const db = new InMemoryDb();
    const sample = CASES.find((c) => c.name === 'E-17 SystemState')!;
    await expect(
      db.runTransaction(async (tx) => {
        txCreateValidated(tx, sample.schema, sample.path, sample.valid());
        txCreateValidated(tx, sample.schema, 'system_state/other', { nope: 1 });
      }),
    ).rejects.toBeInstanceOf(SchemaValidationError);
    expect(db.writes).toHaveLength(0);
  });
});
