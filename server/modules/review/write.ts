import { txCreateValidated, type TxContext } from '../../lib/firestore.js';
import { ProgressSchema } from '../../lib/schema/index.js';
import type { CurriculumId } from '../../../shared/types/common.js';
import { createEmptyProgress, progressDocPath } from './progressDefaults.js';

/**
 * 가입 트랜잭션용 소유 모듈 쓰기: 목록별 빈 Progress 문서를 만든다(ReviewModule만 Progress를 쓴다, §2.4).
 * 호출자는 트랜잭션 안의 모든 읽기를 끝낸 뒤에 부른다.
 */
export function writeInitialProgress(ctx: TxContext, uid: string, curriculumId: CurriculumId): void {
  txCreateValidated(ctx.tx, ProgressSchema, progressDocPath(uid, curriculumId), createEmptyProgress(uid, curriculumId, ctx.clock));
}
