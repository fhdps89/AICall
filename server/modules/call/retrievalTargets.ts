import { Timestamp } from 'firebase-admin/firestore';
import type { KstDate } from '../../../shared/types/common.js';
import type { Mistake } from '../../../shared/types/entities.js';
import { RETRIEVAL_TARGETS_MAX } from '../../config/caps.js';
import type { Db } from '../../lib/firestore.js';
import { MistakeSchema } from '../../lib/schema/index.js';
import { lectureDocPath } from '../media/paths.js';
import { containsHangul } from './instructionBuilder.js';
import { mistakeDocPath, mistakesCollectionPath } from './paths.js';

/**
 * 「다시 말해 보기」 대상 선택(통화 시작 때 1회). 결과는 `CallSession.retrieval_targets`에만 쓴다. `Mistake.status`는 바꾸지 않는다.
 *  - `status = due_call`이고, 그 강의(`last_lecture_date`)의 `delivered_at` 또는 `opened_at`이 통화 시작보다 이른 실수만.
 *  - `unaided_retry = true` 먼저, 나머지는 `last_tested_at`이 오래된 것(미시험 우선). 같으면 `created_at`, `mistake_id` 순.
 *  - 최대 3개.
 * 지시서는 영어 전용이라 정답 표현이 비었거나 한글이 섞인 실수는 대상에서 뺀다(지시서 목표로 쓸 수 없다).
 */

export interface LectureTimes {
  delivered_at: Timestamp | null;
  opened_at: Timestamp | null;
}

export interface TargetCandidate {
  mistake: Mistake;
  /** 그 실수가 들어간 강의. 강의가 없으면 null(대상 아님). */
  lecture: LectureTimes | null;
}

function earlierThan(value: Timestamp | null, startMs: number): boolean {
  return value !== null && value.toMillis() < startMs;
}

/** 강의를 받았거나 열어 본 뒤에 시작한 통화인가. */
export function lectureReachedBefore(lecture: LectureTimes | null, callStart: Date): boolean {
  if (lecture === null) {
    return false;
  }
  const startMs = callStart.getTime();
  return earlierThan(lecture.delivered_at, startMs) || earlierThan(lecture.opened_at, startMs);
}

function usableGoal(mistake: Mistake): boolean {
  const phrase = mistake.natural_phrase.trim();
  return phrase.length > 0 && !containsHangul(phrase);
}

function compareTargets(a: Mistake, b: Mistake): number {
  if (a.unaided_retry !== b.unaided_retry) {
    return a.unaided_retry ? -1 : 1;
  }
  const at = a.last_tested_at?.toMillis() ?? null;
  const bt = b.last_tested_at?.toMillis() ?? null;
  if (at !== bt) {
    if (at === null) return -1;
    if (bt === null) return 1;
    return at - bt;
  }
  const created = a.created_at.toMillis() - b.created_at.toMillis();
  if (created !== 0) {
    return created;
  }
  return a.mistake_id < b.mistake_id ? -1 : a.mistake_id > b.mistake_id ? 1 : 0;
}

/** 순수 선택 함수. */
export function selectRetrievalTargets(
  candidates: readonly TargetCandidate[],
  callStart: Date,
  max: number = RETRIEVAL_TARGETS_MAX,
): Mistake[] {
  return candidates
    .filter(
      (candidate) =>
        candidate.mistake.status === 'due_call' && usableGoal(candidate.mistake) && lectureReachedBefore(candidate.lecture, callStart),
    )
    .map((candidate) => candidate.mistake)
    .sort(compareTargets)
    .slice(0, Math.max(0, max));
}

function timestampOrNull(value: unknown): Timestamp | null {
  return value instanceof Timestamp ? value : null;
}

async function loadLectureTimes(db: Pick<Db, 'get'>, uid: string, dates: readonly KstDate[]): Promise<Map<KstDate, LectureTimes | null>> {
  const lectures = new Map<KstDate, LectureTimes | null>();
  for (const date of dates) {
    const data = await db.get(lectureDocPath(uid, date));
    lectures.set(
      date,
      data === null ? null : { delivered_at: timestampOrNull(data.delivered_at), opened_at: timestampOrNull(data.opened_at) },
    );
  }
  return lectures;
}

/**
 * 계정의 `due_call` 실수를 읽고(질의 1번) 강의 날짜별로 강의 문서를 읽어(날짜당 1번) 대상을 고른다. 쓰기는 하지 않는다.
 */
export async function loadRetrievalTargets(db: Pick<Db, 'get' | 'list'>, uid: string, callStart: Date): Promise<Mistake[]> {
  const rows = await db.list(mistakesCollectionPath(uid), { field: 'status', op: '==', value: 'due_call' });
  const mistakes = rows.map((row) => MistakeSchema.parse(row.data) as Mistake);
  const dates = [...new Set(mistakes.map((mistake) => mistake.last_lecture_date).filter((date): date is KstDate => date !== null))];
  const lectures = await loadLectureTimes(db, uid, dates);
  const candidates = mistakes.map((mistake) => ({
    mistake,
    lecture: mistake.last_lecture_date === null ? null : (lectures.get(mistake.last_lecture_date) ?? null),
  }));
  return selectRetrievalTargets(candidates, callStart);
}

/** 이미 고른 대상(`retrieval_targets`)을 id 순서 그대로 다시 읽는다(서버가 init 전에 재시작된 경우). 없어진 실수는 건너뛴다. */
export async function loadTargetsByIds(db: Pick<Db, 'get'>, uid: string, ids: readonly string[]): Promise<Mistake[]> {
  const targets: Mistake[] = [];
  for (const id of ids) {
    const data = await db.get(mistakeDocPath(uid, id));
    if (data !== null) {
      targets.push(MistakeSchema.parse(data) as Mistake);
    }
  }
  return targets;
}
