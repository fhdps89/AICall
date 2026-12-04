import { Timestamp } from 'firebase-admin/firestore';
import type { CustomTopic, Plan, PlanChange, Progress } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { shiftForInsert } from '../../domain/coach/effectiveLessons.js';
import { canApplyPendingProposal } from '../../domain/coach/proposalGate.js';
import { PlanChangeApplyError, planApplyOutcome } from '../../domain/coach/planChangeApply.js';
import { validateTopicDraft } from '../../domain/coach/topicDraft.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { nextEffectiveLesson } from '../../domain/lessonPace.js';
import { assertOwnedKeys, txUpdateValidated, type Db, type DbTransaction } from '../../lib/firestore.js';
import { MAX_CUSTOM_TOPICS, PlanChangeSchema, PlanSchema, ProgressSchema } from '../../lib/schema/index.js';
import { progressDocPath } from '../review/progressDefaults.js';
import { planDocPath } from './defaults.js';
import { alreadyDecided, changeNotFound, CoachError } from './errors.js';
import { liveProgressOf } from './live.js';
import { planChangeDocPath } from './paths.js';
import { txReadPlan } from './read.js';
import { toGateChange } from './views.js';

/** 승인이 쓰는 Plan 필드(기준점 두 개·속도·갱신 시각). 다른 Plan 필드(요일·분·시각·custom_topics)는 건드리지 않는다. */
export const PLAN_APPROVE_FIELDS = ['anchor_lesson_index', 'anchor_completed_calls', 'lessons_per_call', 'updated_at'] as const;
/** `add_topic` 승인이 쓰는 Plan 필드(`custom_topics`와 완료 뒤 넘침일 때만 기준점 두 개·갱신 시각). */
export const PLAN_ADD_TOPIC_FIELDS = ['custom_topics', 'anchor_lesson_index', 'anchor_completed_calls', 'updated_at'] as const;
export const PLAN_CHANGE_DECIDE_FIELDS = ['status', 'before', 'after', 'decided_at'] as const;

export interface ApproveOptions {
  /** 채팅 빠른 답(「응」)으로 승인하면 true. 같은 대화(`sessionId`) 카드만 받는다. */
  viaQuickReply: boolean;
  sessionId?: string;
}

export interface ApproveResult {
  change: PlanChange;
  plan: Plan;
  progress: Progress;
}

/** 같은 트랜잭션에서 제안·Plan·Progress를 읽는다(모든 쓰기보다 먼저). Progress는 읽기만 한다(ReviewModule 소유). */
export async function txReadChangeContext(
  tx: DbTransaction,
  uid: string,
  changeId: string,
): Promise<{ change: PlanChange; plan: Plan; progress: Progress }> {
  const raw = await tx.get(planChangeDocPath(uid, changeId));
  if (raw === null) throw changeNotFound();
  const change = PlanChangeSchema.parse(raw) as PlanChange;
  if (change.uid !== uid) throw changeNotFound();
  const plan = await txReadPlan(tx, uid, change.curriculum_id);
  const progressRaw = await tx.get(progressDocPath(uid, change.curriculum_id));
  if (plan === null || progressRaw === null) throw changeNotFound();
  return { change, plan, progress: ProgressSchema.parse(progressRaw) as Progress };
}

/**
 * API-32 승인(쓰기 2건: Plan 1 + PlanChange 1, `Progress` 쓰기 0). 같은 트랜잭션(Read-Before-Write)에서 Progress를 읽어
 * 지금 계산한 위치와 `completed_calls`를 새 기준점으로 저장한다. 경합이면 트랜잭션이 다시 돌고 stale 검사도 다시 한다.
 * 대기 상태가 아니면 409 `INVALID_TRANSITION`, 10분 넘은 카드는 409 `EXPIRED`, 제안 뒤 위치·속도가 바뀌었으면 409 `STALE`.
 */
export async function approvePlanChange(
  deps: { db: Db; clock: Clock },
  uid: string,
  changeId: string,
  options: ApproveOptions,
): Promise<ApproveResult> {
  return deps.db.runTransaction(async (tx) => {
    const { change, plan, progress } = await txReadChangeContext(tx, uid, changeId);
    const now = deps.clock.now();
    const gate = canApplyPendingProposal(toGateChange(change), {
      nowMs: now.getTime(),
      viaQuickReply: options.viaQuickReply,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    });
    if (!gate.ok) {
      if (gate.reason === 'not_pending') throw alreadyDecided();
      if (gate.reason === 'expired') throw new CoachError('EXPIRED', gate.reply);
      throw new CoachError('INVALID_TRANSITION', gate.reply);
    }
    if (change.intent === 'add_topic') {
      return txApproveAddTopic(tx, { uid, changeId, change, plan, progress, now });
    }
    const live = liveProgressOf(plan, progress);
    let outcome;
    try {
      outcome = planApplyOutcome({ change, plan, live });
    } catch (error) {
      if (error instanceof PlanChangeApplyError) {
        if (error.reason === 'stale') throw new CoachError('STALE', error.message);
        if (error.reason === 'not_pending') throw alreadyDecided();
        throw new CoachError('INVALID_TRANSITION', error.message);
      }
      throw error;
    }
    const updatedAt = Timestamp.fromDate(now);
    const planPatch = { ...outcome.patch, updated_at: updatedAt };
    assertOwnedKeys(planPatch, PLAN_APPROVE_FIELDS);
    txUpdateValidated(tx, PlanSchema, planDocPath(uid, change.curriculum_id), planPatch);
    const changePatch = { status: 'approved' as const, before: outcome.before, after: outcome.after, decided_at: updatedAt };
    assertOwnedKeys(changePatch, PLAN_CHANGE_DECIDE_FIELDS);
    txUpdateValidated(tx, PlanChangeSchema, planChangeDocPath(uid, changeId), changePatch);
    return { change: { ...change, ...changePatch }, plan: { ...plan, ...planPatch }, progress };
  });
}

function txApproveAddTopic(
  tx: DbTransaction,
  ctx: { uid: string; changeId: string; change: PlanChange; plan: Plan; progress: Progress; now: Date },
): ApproveResult {
  const { uid, changeId, change, plan, progress, now } = ctx;
  if (plan.custom_topics.length >= MAX_CUSTOM_TOPICS) {
    throw new CoachError('INVALID_TRANSITION', `이 목록에는 직접 추가한 토픽이 이미 ${MAX_CUSTOM_TOPICS}개 있어요. 하나를 되돌린 뒤 추가할 수 있어요.`);
  }
  const proposed = change.after.custom_topics?.find((t) => t.change_id === change.change_id);
  if (!proposed) {
    throw new CoachError('INVALID_TRANSITION', '추가할 토픽 정보를 찾을 수 없어요. 코치에게 다시 요청해 주세요.');
  }
  const validated = validateTopicDraft(proposed);
  if (!validated.ok) {
    throw new CoachError('INVALID_TRANSITION', '토픽 내용이 올바르지 않아요. 코치에게 다시 요청해 주세요.');
  }
  const eff = nextEffectiveLesson(plan, progress, loadCurriculum(change.curriculum_id));
  const curIdx = Math.min(eff.raw, eff.lessons.length);
  const updatedAt = Timestamp.fromDate(now);
  const approvedTopic: CustomTopic = {
    topic_id: proposed.topic_id,
    title_en: validated.draft.title_en,
    goal_en: validated.draft.goal_en,
    key_phrases_en: validated.draft.key_phrases_en,
    insert_after_index: curIdx - 1,
    change_id: change.change_id,
    added_at: updatedAt,
  };
  const nextTopics = [...shiftForInsert(plan.custom_topics, curIdx), approvedTopic];
  const reanchored = eff.raw > curIdx;
  const planPatch: Partial<Plan> = reanchored
    ? {
        custom_topics: nextTopics,
        anchor_lesson_index: curIdx,
        anchor_completed_calls: progress.completed_calls,
        updated_at: updatedAt,
      }
    : {
        custom_topics: nextTopics,
        updated_at: updatedAt,
      };
  assertOwnedKeys(planPatch, PLAN_ADD_TOPIC_FIELDS);
  txUpdateValidated(tx, PlanSchema, planDocPath(uid, change.curriculum_id), planPatch);

  const before: Partial<Plan> = reanchored
    ? {
        custom_topics: plan.custom_topics,
        anchor_lesson_index: plan.anchor_lesson_index,
        anchor_completed_calls: plan.anchor_completed_calls,
      }
    : { custom_topics: plan.custom_topics };
  const after: Partial<Plan> = reanchored
    ? {
        custom_topics: nextTopics,
        anchor_lesson_index: curIdx,
        anchor_completed_calls: progress.completed_calls,
      }
    : { custom_topics: nextTopics };
  const changePatch = { status: 'approved' as const, before, after, decided_at: updatedAt };
  assertOwnedKeys(changePatch, PLAN_CHANGE_DECIDE_FIELDS);
  txUpdateValidated(tx, PlanChangeSchema, planChangeDocPath(uid, changeId), changePatch);
  return { change: { ...change, ...changePatch }, plan: { ...plan, ...planPatch }, progress };
}
