import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../server/adapters/clock.js';
import { raiseOpsAlert } from '../../server/internal/opsAlerts.js';
import { OwnershipError, assertOwnedKeys, setValidated, type OwnedPatch } from '../../server/lib/firestore.js';
import { InMemoryDb } from '../../server/lib/inMemoryDb.js';
import * as S from '../../server/lib/schema/index.js';
import { createDefaultPlan, planDocPath } from '../../server/modules/plan/defaults.js';
import { createEmptyProgress, progressDocPath } from '../../server/modules/review/progressDefaults.js';
import { OPS_ALERT_CODES } from '../../shared/types/common.js';
import type { CallSession, DailyLecture, Mistake, Plan, UsageDaily } from '../../shared/types/entities.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// §2.4 필드 단위 단일 소유표를 데이터로 옮긴 것. `fields`가 없으면 전체 필드를 소유한다.
type Owner = 'AccountModule' | 'CallModule' | 'ReviewModule' | 'PlanModule' | 'MediaModule' | 'LectureModule' | 'OpsHelper';
interface OwnershipRow {
  entity: string;
  /** 저장 위치. {x}는 자리 표시. */
  location: RegExp;
  owners: Array<{ module: Owner; fields?: string[] }>;
}

const OWNERSHIP: OwnershipRow[] = [
  { entity: 'Account', location: /^accounts\/[^/]+$/, owners: [{ module: 'AccountModule' }] },
  { entity: 'BetaInvite', location: /^beta_invites\/[^/]+$/, owners: [{ module: 'AccountModule' }] },
  { entity: 'PushSubscription', location: /^accounts\/[^/]+\/push_subs\/[^/]+$/, owners: [{ module: 'AccountModule' }] },
  {
    entity: 'CallSession',
    location: /^accounts\/[^/]+\/calls\/[^/]+$/,
    owners: [
      {
        module: 'CallModule',
        fields: [
          'call_id', 'uid', 'account_kind', 'curriculum_id', 'engine_name', 'instruction_hash', 'instruction_tokens',
          'status', 'end_reason', 'started_at', 'ended_at', 'last_heartbeat_at', 'duration_sec', 't_first_audio_ms',
          'retrieval_targets', 'live_cost_usd', 'created_at',
        ],
      },
      {
        module: 'ReviewModule',
        fields: ['status', 'qualified', 'user_turns', 'retrieval_missed', 'retrieval_results', 'review_cost_usd', 'cost_usd'],
      },
    ],
  },
  { entity: 'Transcript', location: /^accounts\/[^/]+\/calls\/[^/]+\/transcript\/main$/, owners: [{ module: 'ReviewModule' }] },
  { entity: 'Progress', location: /^accounts\/[^/]+\/progress\/[^/]+$/, owners: [{ module: 'ReviewModule' }] },
  { entity: 'AskedPhrase', location: /^accounts\/[^/]+\/asked_phrases\/[^/]+$/, owners: [{ module: 'ReviewModule' }] },
  {
    entity: 'Mistake',
    location: /^accounts\/[^/]+\/mistakes\/[^/]+$/,
    owners: [
      {
        module: 'ReviewModule',
        fields: [
          'mistake_id', 'uid', 'category', 'user_phrase', 'natural_phrase', 'reason_ko', 'origin', 'status', 'unaided_retry',
          'repeat_count', 'source_call_id', 'last_tested_call_id', 'last_tested_at', 'last_recurred_at', 'graduated_at',
          'recent_events', 'created_at', 'updated_at',
        ],
      },
      { module: 'LectureModule', fields: ['status', 'last_lecture_date'] },
    ],
  },
  { entity: 'Plan', location: /^accounts\/[^/]+\/plan\/[^/]+$/, owners: [{ module: 'PlanModule' }] },
  { entity: 'PlanChange', location: /^accounts\/[^/]+\/plan_changes\/[^/]+$/, owners: [{ module: 'PlanModule' }] },
  { entity: 'CoachMemory', location: /^accounts\/[^/]+\/coach_memories\/[^/]+$/, owners: [{ module: 'PlanModule' }] },
  { entity: 'CoachMessage', location: /^accounts\/[^/]+\/coach_messages\/[^/]+$/, owners: [{ module: 'PlanModule' }] },
  { entity: 'CallRecording', location: /^accounts\/[^/]+\/calls\/[^/]+\/recording\/main$/, owners: [{ module: 'MediaModule' }] },
  {
    entity: 'DailyLecture',
    location: /^accounts\/[^/]+\/lectures\/[^/]+$/,
    owners: [
      {
        module: 'LectureModule',
        fields: [
          'lecture_id', 'uid', 'date', 'version_no', 'mistake_ids', 'script_text', 'audio_mime', 'audio_bitrate_kbps',
          'audio_sample_rate_hz', 'audio_bytes', 'audio_sha256', 'audio_duration_sec', 'quiz_items', 'delivered_at',
          'delivered_channel', 'delivery_skipped', 'opened_at', 'played_at', 'completed_at', 'downloaded_at', 'created_at',
        ],
      },
      {
        module: 'MediaModule',
        fields: ['drive_file_id', 'drive_path', 'drive_uploaded_at', 'drive_verified_at', 'playable', 'expires_at'],
      },
    ],
  },
  { entity: 'LectureJob', location: /^lecture_jobs\/[^/]+$/, owners: [{ module: 'LectureModule' }] },
  { entity: 'SystemState', location: /^system_state\/main$/, owners: [{ module: 'LectureModule', fields: ['last_internal_run_at'] }] },
  { entity: 'MediaAudit', location: /^media_audit\/[^/]+$/, owners: [{ module: 'MediaModule' }] },
  { entity: 'DriveState', location: /^system_state\/drive$/, owners: [{ module: 'MediaModule' }] },
  {
    entity: 'UsageDaily',
    location: /^usage_daily\/[^/]+$/,
    owners: [
      { module: 'CallModule', fields: ['call_sec_used', 'call_sec_refunded', 'call_starts'] },
      { module: 'LectureModule', fields: ['lecture_success', 'tts_sec_success', 'tts_sec_failed'] },
      { module: 'PlanModule', fields: ['coach_msgs', 'coach_cost_usd'] },
    ],
  },
  { entity: 'OpsAlert', location: /^ops_alerts\/[^/]+$/, owners: [{ module: 'OpsHelper' }] },
];

const rowFor = (entity: string): OwnershipRow => {
  const row = OWNERSHIP.find((candidate) => candidate.entity === entity);
  if (!row) {
    throw new Error(`no ownership row for ${entity}`);
  }
  return row;
};

const FOREIGN_FIELDS_OK_FOR_SHARED_STATUS = new Set(['status']);

describe('OwnedPatch (compile time)', () => {
  it('accepts only the owned keys of the entity', () => {
    type PlanPaceFields = 'lessons_per_call' | 'minutes_per_day';
    const ok: OwnedPatch<Plan, PlanPaceFields> = { lessons_per_call: 2, minutes_per_day: null };
    const partial: OwnedPatch<Plan, PlanPaceFields> = { minutes_per_day: 7 };
    const empty: OwnedPatch<Plan, PlanPaceFields> = {};
    // @ts-expect-error anchor_lesson_index는 이 소유 목록에 없다
    const foreign: OwnedPatch<Plan, PlanPaceFields> = { anchor_lesson_index: 3 };
    // @ts-expect-error 소유 필드라도 값 타입이 맞아야 한다
    const wrongType: OwnedPatch<Plan, PlanPaceFields> = { lessons_per_call: 4 };
    // @ts-expect-error 존재하지 않는 키는 K에 넣을 수 없다
    type BadKey = OwnedPatch<Plan, 'not_a_field'>;

    const callOwned: OwnedPatch<CallSession, 'status' | 'end_reason'> = { status: 'ended', end_reason: 'user_hangup' };
    // @ts-expect-error CallModule 복기 필드(qualified)는 통화 중 소유 목록 밖이다
    const reviewField: OwnedPatch<CallSession, 'status' | 'end_reason'> = { qualified: true };

    expect([ok, partial, empty, foreign, wrongType, callOwned, reviewField]).toHaveLength(7);
    const unused: BadKey | undefined = undefined;
    expect(unused).toBeUndefined();
  });
});

describe('assertOwnedKeys (runtime)', () => {
  it('passes when every key is owned, including the empty patch', () => {
    expect(() => assertOwnedKeys({ lessons_per_call: 2 }, ['lessons_per_call', 'minutes_per_day'])).not.toThrow();
    expect(() => assertOwnedKeys({}, ['lessons_per_call'])).not.toThrow();
  });

  it('throws OwnershipError naming every foreign key', () => {
    let caught: unknown;
    try {
      assertOwnedKeys({ lessons_per_call: 2, anchor_lesson_index: 1, uid: 'x' }, ['lessons_per_call']);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OwnershipError);
    expect((caught as OwnershipError).keys).toEqual(['anchor_lesson_index', 'uid']);
    expect((caught as OwnershipError).code).toBe('OWNERSHIP_VIOLATION');
  });
});

describe('§2.4 ownership table', () => {
  const schemaKeys: Record<string, string[]> = {
    CallSession: Object.keys(S.CallSessionSchema.shape),
    Mistake: Object.keys(S.MistakeSchema.shape),
    DailyLecture: Object.keys(S.DailyLectureSchema.shape),
    UsageDaily: Object.keys(S.UsageDailySchema.shape),
  };

  it('has one row per storage location of the 20 entities', () => {
    const entities = OWNERSHIP.map((row) => row.entity);
    expect(new Set(entities).size).toBe(entities.length);
    for (const required of [
      'Account', 'BetaInvite', 'PushSubscription', 'CallSession', 'Transcript', 'Progress', 'AskedPhrase', 'Mistake', 'Plan',
      'PlanChange', 'CoachMemory', 'CoachMessage', 'CallRecording', 'DailyLecture', 'LectureJob', 'SystemState', 'MediaAudit',
      'DriveState', 'UsageDaily', 'OpsAlert',
    ]) {
      expect(entities, required).toContain(required);
    }
  });

  it('splits shared entities into field sets that do not overlap (status is the one shared transition field)', () => {
    for (const entity of ['CallSession', 'Mistake', 'DailyLecture', 'UsageDaily']) {
      const owned = rowFor(entity).owners.map((owner) => owner.fields ?? []);
      const seen = new Map<string, number>();
      for (const fields of owned) {
        for (const field of fields) {
          seen.set(field, (seen.get(field) ?? 0) + 1);
        }
      }
      const overlaps = [...seen].filter(([, count]) => count > 1).map(([field]) => field);
      expect(overlaps.every((field) => FOREIGN_FIELDS_OK_FOR_SHARED_STATUS.has(field)), `${entity}: ${overlaps}`).toBe(true);
    }
  });

  it('only lists fields that exist in the schema, and covers every schema field except the unowned cap_429_count', () => {
    for (const [entity, keys] of Object.entries(schemaKeys)) {
      const listed = new Set(rowFor(entity).owners.flatMap((owner) => owner.fields ?? []));
      for (const field of listed) {
        expect(keys, `${entity}.${field}`).toContain(field);
      }
      const uncovered = keys.filter((key) => !listed.has(key));
      // UsageDaily의 공통 필드(uid/date/account_kind/updated_at)와 cap_429_count(소유 모듈 미정)는 필드 소유 대상이 아니다.
      const allowedUncovered = entity === 'UsageDaily' ? ['uid', 'date', 'account_kind', 'updated_at', 'cap_429_count'] : [];
      expect(uncovered.sort(), entity).toEqual(allowedUncovered.sort());
    }
  });

  it('gives Plan, PlanChange and coach data to PlanModule alone, and Progress to ReviewModule alone', () => {
    for (const entity of ['Plan', 'PlanChange', 'CoachMemory', 'CoachMessage']) {
      expect(rowFor(entity).owners).toEqual([{ module: 'PlanModule' }]);
    }
    expect(rowFor('Progress').owners).toEqual([{ module: 'ReviewModule' }]);
  });
});

describe('modules write only their own paths and fields', () => {
  const clock = new FixedClock('2026-12-03T01:00:00.000Z');

  it('raiseOpsAlert only creates documents under ops_alerts/', async () => {
    const db = new InMemoryDb();
    for (const code of OPS_ALERT_CODES) {
      await raiseOpsAlert(db, clock, code, 'real', 'detail');
      await raiseOpsAlert(db, clock, code, 'test', 'detail');
      await raiseOpsAlert(db, clock, code, 'real', 'detail again');
    }
    expect(db.writes).toHaveLength(OPS_ALERT_CODES.length * 2);
    for (const write of db.writes) {
      expect(write.op).toBe('create');
      expect(write.path).toMatch(rowFor('OpsAlert').location);
    }
  });

  it('the Plan default is written only to its own plan path, PlanModule territory', async () => {
    const db = new InMemoryDb();
    const plan = createDefaultPlan('u1', 'us_travel', clock);
    await setValidated(db, S.PlanSchema, planDocPath('u1', 'us_travel'), plan);
    expect(db.writes.map((write) => write.path)).toEqual(['accounts/u1/plan/us_travel']);
    expect(db.writes[0]?.path).toMatch(rowFor('Plan').location);
    expect(db.writes[0]?.path).not.toMatch(rowFor('Progress').location);
    // 기본값은 Plan 필드만 담는다(Progress 필드 없음).
    expect(Object.keys(plan).sort()).toEqual(Object.keys(S.PlanSchema.shape).sort());
  });

  it('the empty Progress is written only to its own progress path, ReviewModule territory', async () => {
    const db = new InMemoryDb();
    const progress = createEmptyProgress('u1', 'opic', clock);
    await setValidated(db, S.ProgressSchema, progressDocPath('u1', 'opic'), progress);
    expect(db.writes.map((write) => write.path)).toEqual(['accounts/u1/progress/opic']);
    expect(db.writes[0]?.path).toMatch(rowFor('Progress').location);
    expect(db.writes[0]?.path).not.toMatch(rowFor('Plan').location);
    expect(Object.keys(progress).sort()).toEqual(Object.keys(S.ProgressSchema.shape).sort());
  });

  it('Plan and Progress are per curriculum: one document each per curriculum_id', async () => {
    const db = new InMemoryDb();
    for (const id of ['us_travel', 'opic'] as const) {
      await setValidated(db, S.PlanSchema, planDocPath('u1', id), createDefaultPlan('u1', id, clock));
      await setValidated(db, S.ProgressSchema, progressDocPath('u1', id), createEmptyProgress('u1', id, clock));
    }
    expect(db.paths()).toEqual([
      'accounts/u1/plan/opic',
      'accounts/u1/plan/us_travel',
      'accounts/u1/progress/opic',
      'accounts/u1/progress/us_travel',
    ]);
  });

  // 정적 검사: 모듈 소스가 다른 모듈의 저장 위치 조각을 문자열로 쓰지 않는다.
  const FOREIGN_FRAGMENTS: Record<string, string[]> = {
    plan: ['/progress/', 'progress/', '/mistakes/', '/calls/', '/lectures/', 'lecture_jobs', 'ops_alerts'],
    review: ['/plan/', '/plan_changes/', 'coach_memories', 'coach_messages', '/lectures/', 'lecture_jobs', 'ops_alerts'],
  };

  for (const [moduleName, fragments] of Object.entries(FOREIGN_FRAGMENTS)) {
    it(`server/modules/${moduleName} does not name other modules' storage locations`, () => {
      const dir = path.join(REPO_ROOT, 'server', 'modules', moduleName);
      const files = readdirSync(dir).filter((file) => file.endsWith('.ts'));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const source = readFileSync(path.join(dir, file), 'utf8');
        // 자기 소유 위치 문자열을 지운 뒤 남은 부분에서만 찾는다.
        const own = moduleName === 'plan' ? /accounts\/\$\{uid\}\/plan\/\$\{curriculumId\}/g : /accounts\/\$\{uid\}\/progress\/\$\{curriculumId\}/g;
        const text = source.replace(own, '');
        for (const fragment of fragments) {
          expect(text.includes(fragment), `${moduleName}/${file} mentions ${fragment}`).toBe(false);
        }
      }
    });
  }

  it('field-level types still line up with the shared entity types used above', () => {
    // 컴파일 타임 확인용: 소유표에서 쓰는 키가 실제 타입의 키다.
    const keys: Array<keyof Mistake | keyof DailyLecture | keyof UsageDaily> = ['last_lecture_date', 'playable', 'coach_msgs'];
    expect(keys).toHaveLength(3);
  });
});
