import { Timestamp } from 'firebase-admin/firestore';
import type { CurriculumId } from '../../../shared/types/common.js';
import type { Plan, PlanChange, Progress } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { shiftForRemove, topicEffectiveIndex } from '../../domain/coach/effectiveLessons.js';
import { pickUndoTarget, type PickUndoResult } from '../../domain/coach/progressAdjust.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { nextEffectiveLesson } from '../../domain/lessonPace.js';
import { assertOwnedKeys, txUpdateValidated, type Db } from '../../lib/firestore.js';
import { PlanChangeSchema, PlanSchema } from '../../lib/schema/index.js';
import { planDocPath } from './defaults.js';
import { CoachError } from './errors.js';
import { PLAN_APPROVE_FIELDS, txReadChangeContext } from './approve.js';
import { CURRICULUM_LABEL_KO, liveProgressOf } from './live.js';
import { planChangesCollectionPath } from './paths.js';
import { toUndoCandidate } from './views.js';

export const PLAN_CHANGE_REVERT_FIELDS = ['status', 'reverted_at'] as const;
/** `add_topic` 되돌리기가 쓰는 Plan 필드(`custom_topics`와 갱신 시각만; 기준점은 건드리지 않는다). */
export const PLAN_ADD_TOPIC_REVERT_FIELDS = ['custom_topics', 'updated_at'] as const;

/** 한 목록의 승인된 변경 목록(되돌리기 후보). 단일 필드 동등 질의. */
export async function listApprovedChanges(db: Pick<Db, 'list'>, uid: string, curriculumId: CurriculumId): Promise<PlanChange[]> {
  const docs = await db.list(planChangesCollectionPath(uid), { field: 'status', op: '==', value: 'approved' });
  return docs.map((d) => PlanChangeSchema.parse(d.data) as PlanChange).filter((c) => c.curriculum_id === curriculumId);
}

/** 되돌리기 대상 미리 보기(쓰기 0). 채팅의 `undo` 의도가 되돌리기 카드를 만들 때 쓴다. */
export function previewUndo(approved: readonly PlanChange[], plan: Plan, progress: Progress): PickUndoResult {
  return pickUndoTarget(approved.map(toUndoCandidate), liveProgressOf(plan, progress), CURRICULUM_LABEL_KO[plan.curriculum_id]);
}

/**
 * API-34 되돌리기(쓰기 2건: Plan 1 + PlanChange 1, Progress 쓰기 0). `pickUndoTarget`이 고른 가장 최근 승인 변경 하나만,
 * 그 변경이 바꾼 항목(기준점·속도)만 `before`로 복원한다. 그 뒤 정상 통화로 위치가 움직였으면 409 `STALE`,
 * 가장 최근 승인 변경이 아니거나 승인 상태가 아니면 409 `INVALID_TRANSITION`.
 * 후보 목록은 트랜잭션 밖에서 읽고, 트랜잭션 안에서 대상 변경·Plan·Progress를 다시 읽어 판정한다.
 */
export async function revertPlanChangeOnServer(
  deps: { db: Db; clock: Clock },
  uid: string,
  changeId: string,
): Promise<{ change: PlanChange; plan: Plan; progress: Progress }> {
  const pre = await deps.db.get(`${planChangesCollectionPath(uid)}/${changeId}`);
  const preChange = pre === null ? null : (PlanChangeSchema.parse(pre) as PlanChange);
  const approved = preChange === null || preChange.intent === 'add_topic' ? [] : await listApprovedChanges(deps.db, uid, preChange.curriculum_id);
  return deps.db.runTransaction(async (tx) => {
    const { change, plan, progress } = await txReadChangeContext(tx, uid, changeId);
    if (change.status !== 'approved' || change.reverted_at !== null) {
      throw new CoachError('INVALID_TRANSITION', '승인된 변경만 되돌릴 수 있어요.');
    }
    if (change.intent === 'add_topic') {
      const target = plan.custom_topics.find((t) => t.change_id === change.change_id);
      if (!target) {
        throw new CoachError('INVALID_TRANSITION', '이 토픽은 이미 목록에 없어요.');
      }
      const base = loadCurriculum(change.curriculum_id);
      const eff = nextEffectiveLesson(plan, progress, base);
      const topicEffIdx = topicEffectiveIndex(base, plan.custom_topics, target.topic_id);
      if (topicEffIdx === null) {
        throw new CoachError('INVALID_TRANSITION', '이 토픽은 이미 목록에 없어요.');
      }
      const curIdx = Math.min(eff.raw, eff.lessons.length);
      if (curIdx > topicEffIdx) {
        throw new CoachError('STALE', '이미 지난 토픽은 학습 기록 보존을 위해 되돌릴 수 없어요.');
      }
      const nextTopics = shiftForRemove(plan.custom_topics, target.topic_id);
      const now = Timestamp.fromDate(deps.clock.now());
      const planPatch = { custom_topics: nextTopics, updated_at: now };
      assertOwnedKeys(planPatch, PLAN_ADD_TOPIC_REVERT_FIELDS);
      txUpdateValidated(tx, PlanSchema, planDocPath(uid, change.curriculum_id), planPatch);
      const changePatch = { status: 'reverted' as const, reverted_at: now };
      assertOwnedKeys(changePatch, PLAN_CHANGE_REVERT_FIELDS);
      txUpdateValidated(tx, PlanChangeSchema, `${planChangesCollectionPath(uid)}/${changeId}`, changePatch);
      return { change: { ...change, ...changePatch }, plan: { ...plan, ...planPatch }, progress };
    }
    const candidates = approved.filter((c) => c.change_id !== changeId).concat([change]);
    const pick = previewUndo(candidates, plan, progress);
    if (!pick.ok) {
      throw new CoachError(pick.reason === 'moved' ? 'STALE' : 'INVALID_TRANSITION', pick.reply);
    }
    if (pick.change_id !== changeId) {
      throw new CoachError('INVALID_TRANSITION', '가장 최근에 승인한 변경만 되돌릴 수 있어요.');
    }
    const now = Timestamp.fromDate(deps.clock.now());
    const planPatch = { ...pick.restore, updated_at: now };
    assertOwnedKeys(planPatch, PLAN_APPROVE_FIELDS);
    txUpdateValidated(tx, PlanSchema, planDocPath(uid, change.curriculum_id), planPatch);
    const changePatch = { status: 'reverted' as const, reverted_at: now };
    assertOwnedKeys(changePatch, PLAN_CHANGE_REVERT_FIELDS);
    txUpdateValidated(tx, PlanChangeSchema, `${planChangesCollectionPath(uid)}/${changeId}`, changePatch);
    return { change: { ...change, ...changePatch }, plan: { ...plan, ...planPatch }, progress };
  });
}
