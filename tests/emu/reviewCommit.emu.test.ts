/**
 * S3-2 수용 기준 3(에뮬레이터): `reviews/run`과 정상 종료 요청이 같은 통화를 동시에 커밋해도 실제 Firestore 트랜잭션에서
 * `reviewed` 전환·`Progress` 누적·신규 실수가 한 번만 일어난다. `npm run test:emu`로만 돈다(FIRESTORE_EMULATOR_HOST 필요).
 * 실제 Firebase 프로젝트에 연결하지 않는다(demo- 프로젝트 ID).
 */
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClock } from '../../server/adapters/clock.js';
import { createAdminDb, createValidated, type Db } from '../../server/lib/firestore.js';
import { CallSessionSchema, PlanSchema, ProgressSchema } from '../../server/lib/schema/index.js';
import { newUlid } from '../../server/lib/ulid.js';
import { callDocPath } from '../../server/modules/call/paths.js';
import { createDefaultPlan, planDocPath } from '../../server/modules/plan/defaults.js';
import { txReadPlan } from '../../server/modules/plan/read.js';
import { commitReview } from '../../server/modules/review/commit.js';
import { mistakesCollectionPath } from '../../server/modules/review/paths.js';
import { createEmptyProgress, progressDocPath } from '../../server/modules/review/progressDefaults.js';
import type { CallSession } from '../../shared/types/entities.js';

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;
let app: App;
let db: Db;
const clock = new FixedClock('2026-12-03T01:00:00.000Z');

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_HOST is not set: run through `npm run test:emu`');
  app = initializeApp({ projectId: 'demo-onecall-emu' }, `emu-${Date.now()}`);
  const firestore = getFirestore(app);
  firestore.settings({ ignoreUndefinedProperties: true });
  db = createAdminDb(firestore);
});
afterAll(async () => {
  if (app) await deleteApp(app);
});

async function seed(uid: string): Promise<CallSession> {
  await createValidated(db, PlanSchema, planDocPath(uid, 'us_travel'), { ...createDefaultPlan(uid, 'us_travel', clock), lessons_per_call: 2 });
  await createValidated(db, ProgressSchema, progressDocPath(uid, 'us_travel'), createEmptyProgress(uid, 'us_travel', clock));
  const now = Timestamp.fromDate(clock.now());
  const call: CallSession = {
    call_id: newUlid(clock),
    uid,
    account_kind: 'test',
    curriculum_id: 'us_travel',
    engine_name: 'mock-live',
    instruction_hash: 'a'.repeat(64),
    instruction_tokens: 100,
    status: 'ended',
    end_reason: 'user_hangup',
    started_at: now,
    ended_at: Timestamp.fromMillis(now.toMillis() + 200_000),
    last_heartbeat_at: null,
    duration_sec: 200,
    t_first_audio_ms: null,
    retrieval_targets: [],
    live_cost_usd: 0,
    qualified: null,
    user_turns: null,
    retrieval_missed: false,
    retrieval_results: [],
    review_cost_usd: null,
    cost_usd: null,
    created_at: now,
  };
  await createValidated(db, CallSessionSchema, callDocPath(uid, call.call_id), call);
  return call;
}

describe('review commit on the Firestore emulator (acceptance 3)', () => {
  it('5 concurrent commits of one call: one reviewed transition, Progress +1 call / +2 lessons, one new mistake, Plan untouched', async () => {
    const uid = `emu-${newUlid(clock)}`;
    const call = await seed(uid);
    const planBefore = await db.get(planDocPath(uid, 'us_travel'));
    const input = {
      transcript: {
        source: 'verbatim_stt' as const,
        turns: [{ seq: 0, speaker: 'user' as const, source: 'verbatim_stt' as const, text: 'I go to the airport yesterday', offset_ms: 0, pause_ms: 0 }],
        userTurns: 1,
      },
      hasMaterial: true,
      sttCostUsd: 0,
      analysis: {
        output: {
          items: [{ type: 'grammar' as const, user_phrase: 'I go to the airport yesterday', natural_phrase: 'I went to the airport yesterday', reason_ko: '과거 시제', evidence: 'I go to the airport yesterday' }],
          repeated: [],
          retrieval_results: [],
        },
        cost_usd: 0.001,
        knownMistakes: [],
      },
    };
    const results = await Promise.all(Array.from({ length: 5 }, () => commitReview({ db, clock, readPlan: txReadPlan }, uid, call.call_id, input)));
    expect(results.filter((result) => result.committed)).toHaveLength(1);
    const progress = ProgressSchema.parse(await db.get(progressDocPath(uid, 'us_travel')));
    expect(progress.completed_calls).toBe(1);
    expect(progress.completed_lesson_count).toBe(2);
    expect(await db.list(mistakesCollectionPath(uid))).toHaveLength(1);
    expect(CallSessionSchema.parse(await db.get(callDocPath(uid, call.call_id))).status).toBe('reviewed');
    expect(await db.get(planDocPath(uid, 'us_travel'))).toEqual(planBefore);
  });
});
