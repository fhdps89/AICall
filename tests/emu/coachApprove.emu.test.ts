/**
 * S5b-1 엣지(에뮬레이터): 승인(API-32)이 정상 통화 복기(Progress `completed_calls` 증가)·다른 승인과 실제 Firestore 트랜잭션에서
 * 겹쳐도 (a) 같은 카드는 한 번만 승인되고 (b) 승인이 이기면 그 순간 위치·완료 수로 기준점을 잡고, 지면 STALE로 Plan이 그대로다.
 * `npm run test:emu`로만 돈다(FIRESTORE_EMULATOR_HOST 필요). 실제 Firebase 프로젝트에 연결하지 않는다(demo- 프로젝트 ID).
 */
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClock } from '../../server/adapters/clock.js';
import { createAdminDb, createValidated, type Db } from '../../server/lib/firestore.js';
import { PlanChangeSchema, PlanSchema, ProgressSchema } from '../../server/lib/schema/index.js';
import { newUlid } from '../../server/lib/ulid.js';
import { approvePlanChange } from '../../server/modules/plan/approve.js';
import { createDefaultPlan, planDocPath } from '../../server/modules/plan/defaults.js';
import { CoachError } from '../../server/modules/plan/errors.js';
import { planChangeDocPath } from '../../server/modules/plan/paths.js';
import { createEmptyProgress, progressDocPath } from '../../server/modules/review/progressDefaults.js';
import type { PlanChange } from '../../shared/types/entities.js';

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;
let app: App;
let db: Db;
const clock = new FixedClock('2026-12-04T01:00:00.000Z');

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_HOST is not set: run through `npm run test:emu`');
  app = initializeApp({ projectId: 'demo-onecall-emu' }, `emu-coach-${Date.now()}`);
  const firestore = getFirestore(app);
  firestore.settings({ ignoreUndefinedProperties: true });
  db = createAdminDb(firestore);
});
afterAll(async () => {
  if (app) await deleteApp(app);
});

async function seed(uid: string): Promise<string> {
  await createValidated(db, PlanSchema, planDocPath(uid, 'us_travel'), createDefaultPlan(uid, 'us_travel', clock));
  await createValidated(db, ProgressSchema, progressDocPath(uid, 'us_travel'), createEmptyProgress(uid, 'us_travel', clock));
  const snapshot = { anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 as const };
  const change: PlanChange = {
    change_id: newUlid(clock),
    uid,
    curriculum_id: 'us_travel',
    intent: 'pull_forward',
    status: 'proposed',
    before: snapshot,
    after: { ...snapshot, anchor_lesson_index: 2 },
    summary_ko: '미국 여행 1과 → 3과',
    coach_session_id: newUlid(clock),
    proposed_at: Timestamp.fromDate(clock.now()),
    decided_at: null,
    reverted_at: null,
  };
  await createValidated(db, PlanChangeSchema, planChangeDocPath(uid, change.change_id), change);
  return change.change_id;
}

const outcome = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof CoachError ? e.code : `other:${String(e)}`),
  );

describe('S5b-1 approval races on the Firestore emulator', () => {
  it('two simultaneous approvals of the same card: exactly one wins', async () => {
    const uid = `emu-coach-a-${Date.now()}`;
    const id = await seed(uid);
    const results = await Promise.all([
      outcome(approvePlanChange({ db, clock }, uid, id, { viaQuickReply: false })),
      outcome(approvePlanChange({ db, clock }, uid, id, { viaQuickReply: false })),
    ]);
    expect(results.sort()).toEqual(['INVALID_TRANSITION', 'ok']);
    expect((await db.get(planDocPath(uid, 'us_travel')))?.anchor_lesson_index).toBe(2);
  });

  it('approval racing a normal-call review: either approved at the old position or STALE with Plan unchanged', async () => {
    for (let round = 0; round < 5; round += 1) {
      const uid = `emu-coach-b-${Date.now()}-${round}`;
      const id = await seed(uid);
      const review = db.runTransaction(async (tx) => {
        const progress = await tx.get(progressDocPath(uid, 'us_travel'));
        tx.update(progressDocPath(uid, 'us_travel'), { completed_calls: Number(progress?.completed_calls ?? 0) + 1 });
      });
      const [approved] = await Promise.all([outcome(approvePlanChange({ db, clock }, uid, id, { viaQuickReply: false })), review]);
      const plan = await db.get(planDocPath(uid, 'us_travel'));
      const progress = await db.get(progressDocPath(uid, 'us_travel'));
      expect(progress?.completed_calls).toBe(1);
      if (approved === 'ok') {
        expect(plan).toMatchObject({ anchor_lesson_index: 2, anchor_completed_calls: 0 });
      } else {
        expect(approved).toBe('STALE');
        expect(plan).toMatchObject({ anchor_lesson_index: 0, anchor_completed_calls: 0 });
        expect((await db.get(planChangeDocPath(uid, id)))?.status).toBe('proposed');
      }
    }
  });
});
