/**
 * 승인·되돌리기 결과 계산 순수 함수(S5b-1). 현행 `src/data/planChangeApply.ts`(AICall main b167296)의
 * `planApplyOutcome`·`planRevertOutcome` 규칙(대기 상태만 적용, 적용할 값이 없으면 거부, 승인 순간 `before` 저장,
 * 되돌리기는 그 변경이 바꾼 항목만 `before`로)을 단일 목록 Plan 기준점으로 옮겼다.
 *
 * 지운 것: 다수 트랙 goals 쓰기, 요일 패턴·마감일·트랙 상태 패치, QA 미리보기 거부, 클라이언트 `db.ts` 직접 쓰기
 * (`applyPlanChange`·`revertPlanChange`). 쓰기는 서버 PlanModule 트랜잭션만 한다(`server/modules/plan/approve.ts`·`revert.ts`).
 */
import type { Plan } from '../../../shared/types/entities.js';
import { sanitizePlanPatch } from '../planValidation.js';
import { isStaleProgressChange, type LiveProgress, type ProgressPlanFields } from './progressAdjust.js';

export type ApplyIntent = 'pull_forward' | 'set_lesson' | 'set_pace';
const APPLY_INTENTS = new Set<string>(['pull_forward', 'set_lesson', 'set_pace']);

export class PlanChangeApplyError extends Error {
  constructor(
    readonly reason: 'not_pending' | 'unsupported' | 'empty' | 'stale' | 'not_approved',
    message: string,
  ) {
    super(message);
    this.name = 'PlanChangeApplyError';
  }
}

export interface ApplyInput {
  change: { intent: string; status: string; after: Partial<Plan>; before: Partial<Plan> };
  plan: Pick<Plan, 'anchor_lesson_index' | 'anchor_completed_calls' | 'lessons_per_call'>;
  live: LiveProgress;
}

export interface ApplyOutcome {
  /** Plan에 쓸 값(기준점 두 개 + 속도). */
  patch: ProgressPlanFields;
  /** 승인 순간 실제 Plan 값. */
  before: ProgressPlanFields;
  /** 적용 값(= patch). */
  after: ProgressPlanFields;
}

/**
 * 승인 결과. 모든 진도 변경(`set_lesson`·`pull_forward`·`set_pace`)은 승인 순간 계산한 위치와 현재 `completed_calls`를
 * 새 기준점으로 저장한다(`set_pace`는 위치를 그대로 두고 속도만 바꾸므로 과거 통화에 새 속도가 소급되지 않는다).
 * 모델이 쓴 값은 그대로 믿지 않고 `sanitizePlanPatch`로 있는 과 번호·속도 1~3만 남긴다. 위치·속도가 제안 뒤 바뀌었으면 stale.
 */
export function planApplyOutcome(input: ApplyInput): ApplyOutcome {
  const { change, plan, live } = input;
  if (change.status !== 'proposed') throw new PlanChangeApplyError('not_pending', `이미 처리된 요청입니다. (현재 상태: ${change.status})`);
  if (!APPLY_INTENTS.has(change.intent)) throw new PlanChangeApplyError('unsupported', '이 제안은 적용할 수 없는 종류예요.');
  const clean = sanitizePlanPatch(change.after, { lessonCount: live.lesson_count });
  const wantsIndex = change.intent !== 'set_pace';
  if ((wantsIndex && clean.anchor_lesson_index === undefined) || (!wantsIndex && clean.lessons_per_call === undefined)) {
    throw new PlanChangeApplyError('empty', '이 제안에는 적용할 수 있는 변경 내용이 없어요. 코치에게 다시 요청해 주세요.');
  }
  if (isStaleProgressChange({ intent: change.intent, before: change.before }, live)) {
    throw new PlanChangeApplyError('stale', '제안 뒤에 진도가 바뀌었어요. 코치에게 다시 요청해 주세요.');
  }
  const patch: ProgressPlanFields = {
    anchor_lesson_index: wantsIndex ? (clean.anchor_lesson_index as number) : live.index,
    anchor_completed_calls: live.completed_calls,
    lessons_per_call: wantsIndex ? live.lessons_per_call : (clean.lessons_per_call as 1 | 2 | 3),
  };
  const before: ProgressPlanFields = {
    anchor_lesson_index: plan.anchor_lesson_index,
    anchor_completed_calls: plan.anchor_completed_calls,
    lessons_per_call: plan.lessons_per_call,
  };
  return { patch, before, after: { ...patch } };
}
