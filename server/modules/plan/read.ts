import type { CurriculumId } from '../../../shared/types/common.js';
import type { Plan } from '../../../shared/types/entities.js';
import type { DbTransaction } from '../../lib/firestore.js';
import { PlanSchema } from '../../lib/schema/index.js';
import { planDocPath } from './defaults.js';

/** 다른 모듈의 트랜잭션 안에서 Plan을 읽기만 하는 함수(PlanModule 소유 문서, 쓰기 없음). 없으면 null. */
export type PlanTxReader = (tx: DbTransaction, uid: string, curriculumId: CurriculumId) => Promise<Plan | null>;

export const txReadPlan: PlanTxReader = async (tx, uid, curriculumId) => {
  const data = await tx.get(planDocPath(uid, curriculumId));
  return data === null ? null : (PlanSchema.parse(data) as Plan);
};
