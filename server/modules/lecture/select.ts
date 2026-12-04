import type { Mistake } from '../../../shared/types/entities.js';
import { LECTURE_ITEMS_MAX } from '../../config/caps.js';

/**
 * 강의 재료 선택(설계서 §4.3, 업무지시서 S4-1). 순수 함수만 둔다.
 *  - 대상: `status=due_lecture && origin=normal_call`. 04:00 실행 시점 스냅샷이다: 그 시각 뒤에 `due_lecture`가 됐거나
 *    `normal_call`로 승격된 실수는 다음 날로 넘긴다(`eligibleSince > cutoff`면 뺀다).
 *  - 우선순위: 재발 > 다시 말해 보기 실패 > 신규(오래된 순). 하루 4개 이하([제안치]), 남는 것은 다음 날.
 */

export type MaterialKind = 'recurrence' | 'retrieval_fail' | 'new';

const KIND_RANK: Record<MaterialKind, number> = { recurrence: 0, retrieval_fail: 1, new: 2 };

/** 이 실수가 마지막으로 `due_lecture`에 들어온 이유. 최근 사건 기록(최대 20건)을 뒤에서부터 본다. */
export function materialKind(mistake: Mistake): MaterialKind {
  for (let i = mistake.recent_events.length - 1; i >= 0; i -= 1) {
    const event = mistake.recent_events[i];
    if (!event || event.to !== 'due_lecture' || event.from === 'due_lecture') continue;
    if (event.trigger === 'review_repeat') return 'recurrence';
    if (event.trigger === 'retrieval_fail') return 'retrieval_fail';
    if (event.trigger === 'review_new') break;
  }
  // 사건이 잘렸거나 due_lecture 안에서 재발만 기록된 경우: 재발 흔적을 먼저 본다.
  if (mistake.repeat_count > 0 || mistake.last_recurred_at !== null) return 'recurrence';
  if (mistake.last_tested_at !== null) return 'retrieval_fail';
  return 'new';
}

/**
 * 강의 대상이 된 시각(ms): 마지막으로 `due_lecture`에 들어온 사건과 마지막 `normal_call` 승격 사건 중 늦은 쪽.
 * 사건이 없으면 `created_at`.
 */
export function eligibleSinceMs(mistake: Mistake): number {
  let entered: number | null = null;
  let promoted: number | null = null;
  for (const event of mistake.recent_events) {
    const at = event.at.toMillis();
    if (event.to === 'due_lecture' && event.from !== 'due_lecture') entered = at;
    if (event.trigger === 'review_promote') promoted = at;
  }
  const base = entered ?? mistake.created_at.toMillis();
  return promoted !== null ? Math.max(base, promoted) : base;
}

/** 스냅샷 시각(`cutoffMs`) 기준 대상 여부. */
export function isLectureMaterial(mistake: Mistake, cutoffMs: number): boolean {
  return mistake.status === 'due_lecture' && mistake.origin === 'normal_call' && eligibleSinceMs(mistake) <= cutoffMs;
}

/** 대상만 골라 우선순위대로 최대 `limit`개. 같은 종류 안에서는 오래된 순(`created_at`, 같으면 `mistake_id`). */
export function selectMaterials(mistakes: readonly Mistake[], cutoffMs: number, limit: number = LECTURE_ITEMS_MAX): Mistake[] {
  return mistakes
    .filter((mistake) => isLectureMaterial(mistake, cutoffMs))
    .map((mistake) => ({ mistake, kind: materialKind(mistake) }))
    .sort((a, b) => {
      const rank = KIND_RANK[a.kind] - KIND_RANK[b.kind];
      if (rank !== 0) return rank;
      const created = a.mistake.created_at.toMillis() - b.mistake.created_at.toMillis();
      if (created !== 0) return created;
      return a.mistake.mistake_id < b.mistake.mistake_id ? -1 : a.mistake.mistake_id > b.mistake.mistake_id ? 1 : 0;
    })
    .slice(0, limit)
    .map((entry) => entry.mistake);
}
