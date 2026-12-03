import { txCreateValidated, type TxContext } from '../../lib/firestore.js';
import { PlanSchema } from '../../lib/schema/index.js';
import type { CurriculumId } from '../../../shared/types/common.js';
import { createDefaultPlan, planDocPath } from './defaults.js';

/**
 * 가입 트랜잭션용 소유 모듈 쓰기: 목록별 기본 Plan 문서를 만든다(PlanModule만 Plan을 쓴다, §2.4).
 * 호출자는 트랜잭션 안의 모든 읽기를 끝낸 뒤에 부른다.
 */
export function writeInitialPlan(ctx: TxContext, uid: string, curriculumId: CurriculumId): void {
  txCreateValidated(ctx.tx, PlanSchema, planDocPath(uid, curriculumId), createDefaultPlan(uid, curriculumId, ctx.clock));
}
