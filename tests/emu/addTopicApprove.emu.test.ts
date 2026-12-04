/**
 * S5b-2 엣지(에뮬레이터): `add_topic` 승인(API-32)이 (a) 같은 카드 동시 승인과 (b) 정상 통화 복기(Progress `completed_calls` 증가)
 * 트랜잭션과 실제 Firestore 트랜잭션에서 경합할 때의 정합성과 Progress 무쓰기 불변식을 검증한다.
 * `npm run test:emu`로만 돈다(FIRESTORE_EMULATOR_HOST 필요). 실제 Firebase 프로젝트에 연결하지 않는다(demo- 프로젝트 ID).
 */
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClock } from '../../server/adapters/clock.js';
import { topicEffectiveIndex } from '../../server/domain/coach/effectiveLessons.js';
import { loadCurriculum } from '../../server/domain/curricula.js';
import { nextEffectiveLesson } from '../../server/domain/lessonPace.js';
import { createAdminDb, createValidated, type Db, type DbTransaction } from '../../server/lib/firestore.js';
import { PlanChangeSchema, PlanSchema, ProgressSchema } from '../../server/lib/schema/index.js';
import { newUlid } from '../../server/lib/ulid.js';
import { approvePlanChange } from '../../server/modules/plan/approve.js';
import { createDefaultPlan, planDocPath } from '../../server/modules/plan/defaults.js';
import { CoachError } from '../../server/modules/plan/errors.js';
import { planChangeDocPath } from '../../server/modules/plan/paths.js';
import { createEmptyProgress, progressDocPath } from '../../server/modules/review/progressDefaults.js';
import type { CustomTopic, PlanChange } from '../../shared/types/entities.js';

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;
let app: App;
let db: Db;
const clock = new FixedClock('2026-12-04T02:00:00.000Z');

beforeAll(() => {
  if (!EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_HOST is not set: run through `npm run test:emu`');
  app = initializeApp({ projectId: 'demo-onecall-emu' }, `emu-add-topic-${Date.now()}`);
  const firestore = getFirestore(app);
  firestore.settings({ ignoreUndefinedProperties: true });
  db = createAdminDb(firestore);
});

afterAll(async () => {
  if (app) await deleteApp(app);
});

async function seedAddTopic(uid: string): Promise<{ changeId: string; topicId: string }> {
  await createValidated(db, PlanSchema, planDocPath(uid, 'us_travel'), createDefaultPlan(uid, 'us_travel', clock));
  await createValidated(db, ProgressSchema, progressDocPath(uid, 'us_travel'), createEmptyProgress(uid, 'us_travel', clock));

  const ts = Timestamp.fromDate(clock.now());
  const changeId = newUlid(clock);
  const topicId = newUlid(clock);
  const proposedTopic: CustomTopic = {
    topic_id: topicId,
    title_en: 'Restaurant reservations',
    goal_en: 'Book a table and confirm time and seating preferences',
    key_phrases_en: ['I would like to book a table for two.', 'Do you have anything near the window?'],
    insert_after_index: -1,
    change_id: changeId,
    added_at: ts,
  };
  const change: PlanChange = {
    change_id: changeId,
    uid,
    curriculum_id: 'us_travel',
    intent: 'add_topic',
    status: 'proposed',
    before: { custom_topics: [] },
    after: { custom_topics: [proposedTopic] },
    summary_ko: "'Restaurant reservations' 토픽을 바로 다음 과로 넣어요.",
    coach_session_id: newUlid(clock),
    proposed_at: ts,
    decided_at: null,
    reverted_at: null,
  };
  await createValidated(db, PlanChangeSchema, planChangeDocPath(uid, change.change_id), change);
  return { changeId, topicId };
}

function spyWritePaths(baseDb: Db): { db: Db; writePaths: string[] } {
  const writePaths: string[] = [];
  const wrapped: Db = {
    get: (path) => baseDb.get(path),
    list: (collectionPath, filter) => baseDb.list(collectionPath, filter),
    countWhere: (collectionPath, field, value) => baseDb.countWhere(collectionPath, field, value),
    create: (path, data) => {
      writePaths.push(path);
      return baseDb.create(path, data);
    },
    set: (path, data) => {
      writePaths.push(path);
      return baseDb.set(path, data);
    },
    update: (path, patch) => {
      writePaths.push(path);
      return baseDb.update(path, patch);
    },
    delete: (path) => {
      writePaths.push(path);
      return baseDb.delete(path);
    },
    runTransaction: <T>(fn: (tx: DbTransaction) => Promise<T>) =>
      baseDb.runTransaction((tx) =>
        fn({
          get: (path) => tx.get(path),
          countWhere: (collectionPath, field, value) => tx.countWhere(collectionPath, field, value),
          create: (path, data) => {
            writePaths.push(path);
            tx.create(path, data);
          },
          set: (path, data) => {
            writePaths.push(path);
            tx.set(path, data);
          },
          update: (path, patch) => {
            writePaths.push(path);
            tx.update(path, patch);
          },
        }),
      ),
  };
  return { db: wrapped, writePaths };
}

describe('S5b-2 add_topic approval races on the Firestore emulator', () => {
  it('(a) two simultaneous approvals of the same add_topic card: exactly one succeeds, the other fails with 409 CoachError, Plan.custom_topics length is 1', async () => {
    const uid = `emu-add-topic-a-${Date.now()}`;
    const { changeId, topicId } = await seedAddTopic(uid);

    const results = await Promise.allSettled([
      approvePlanChange({ db, clock }, uid, changeId, { viaQuickReply: false }),
      approvePlanChange({ db, clock }, uid, changeId, { viaQuickReply: false }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(CoachError);
    const err = rejected[0]?.reason as CoachError;
    expect(err.httpStatus).toBe(409);
    expect(err.code).toBe('INVALID_TRANSITION');

    const plan = PlanSchema.parse(await db.get(planDocPath(uid, 'us_travel')));
    expect(plan.custom_topics).toHaveLength(1);
    expect(plan.custom_topics[0]?.topic_id).toBe(topicId);
  });

  it('(b) approval racing a normal-call review across 5 rounds: topic lands at current next lesson or approval-moment curIdx, and approval never writes Progress', async () => {
    const base = loadCurriculum('us_travel');

    for (let round = 0; round < 5; round += 1) {
      const uid = `emu-add-topic-b-${Date.now()}-${round}`;
      const { changeId, topicId } = await seedAddTopic(uid);
      const progressBefore = ProgressSchema.parse(await db.get(progressDocPath(uid, 'us_travel')));
      const { db: approveDb, writePaths } = spyWritePaths(db);

      const review = db.runTransaction(async (tx) => {
        const progress = await tx.get(progressDocPath(uid, 'us_travel'));
        tx.update(progressDocPath(uid, 'us_travel'), { completed_calls: Number(progress?.completed_calls ?? 0) + 1 });
      });

      const [approveResult] = await Promise.all([
        approvePlanChange({ db: approveDb, clock }, uid, changeId, { viaQuickReply: false }),
        review,
      ]);

      // 승인 경로는 Progress 문서를 쓰지 않는다.
      expect(writePaths.some((p) => p.includes('/progress/'))).toBe(false);
      expect(writePaths.every((p) => p === planDocPath(uid, 'us_travel') || p === planChangeDocPath(uid, changeId))).toBe(true);

      const plan = PlanSchema.parse(await db.get(planDocPath(uid, 'us_travel')));
      const progress = ProgressSchema.parse(await db.get(progressDocPath(uid, 'us_travel')));
      expect(progress).toEqual({ ...progressBefore, completed_calls: 1 });
      expect(plan.custom_topics).toHaveLength(1);

      const eff = nextEffectiveLesson(plan, progress, base);
      const topicIdx = topicEffectiveIndex(base, plan.custom_topics, topicId);
      expect(topicIdx).not.toBeNull();

      if (eff.lesson.topic_id === topicId) {
        // 복기가 먼저 끝났거나 재시도로 복기 뒤 curIdx(=1)에 삽입되어 최종 상태에서도 현재 다음 과다.
        expect(topicIdx).toBe(1);
        expect(plan.custom_topics[0]?.insert_after_index).toBe(0);
      } else {
        // 승인이 복기보다 먼저 끝난 경우: 토픽 위치는 승인 순간 curIdx(=0)이고 Progress는 복기만 바꿨다.
        expect(topicIdx).toBe(0);
        expect(approveResult.plan.custom_topics[0]?.insert_after_index).toBe(-1);
        expect(plan.custom_topics[0]?.insert_after_index).toBe(-1);
      }
    }
  });
});
