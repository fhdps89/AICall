import { Timestamp } from 'firebase-admin/firestore';
import type { AskedPhraseView, MistakesExport, MistakeView } from '../../../shared/types/api.js';
import type { AskedPhrase, Mistake, MistakeStatus } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertTransition } from '../../domain/stateMachines.js';
import { txUpdateValidated, type Db } from '../../lib/firestore.js';
import { AskedPhraseSchema, MistakeSchema } from '../../lib/schema/index.js';
import { MAX_RECENT_EVENTS } from '../../lib/schema/mistake.js';
import { askedPhrasesCollectionPath, mistakeDocPath, mistakesCollectionPath } from './paths.js';

/**
 * 사용자 소유 실수 관리(API-16~20, 설계서 §5 「사용자 소유 실수 관리 API」). 별도 MistakeModule 없이 ReviewModule이 처리한다.
 *  - 편집은 `natural_phrase`·`reason_ko`만(쓰기 1). 제외(`dismissed`)는 SM-2 전이표대로(쓰기 1, `dismissed`에서 다시 제외는 409).
 *  - 목록·내보내기·물어본 표현은 읽기만(쓰기 0).
 *  - 경로가 세션 uid 아래라 남의 `mistake_id`는 없는 것과 같다(null → 404).
 */

const iso = (value: Timestamp | null): string | null => (value === null ? null : value.toDate().toISOString());

export function toMistakeView(mistake: Mistake): MistakeView {
  return {
    mistake_id: mistake.mistake_id,
    category: mistake.category,
    user_phrase: mistake.user_phrase,
    natural_phrase: mistake.natural_phrase,
    reason_ko: mistake.reason_ko,
    origin: mistake.origin,
    status: mistake.status,
    unaided_retry: mistake.unaided_retry,
    repeat_count: mistake.repeat_count,
    source_call_id: mistake.source_call_id,
    last_tested_at: iso(mistake.last_tested_at),
    last_recurred_at: iso(mistake.last_recurred_at),
    graduated_at: iso(mistake.graduated_at),
    last_lecture_date: mistake.last_lecture_date,
    created_at: mistake.created_at.toDate().toISOString(),
    updated_at: mistake.updated_at.toDate().toISOString(),
  };
}

function newestFirst<T extends { created_at: Timestamp }>(a: T, b: T): number {
  return b.created_at.toMillis() - a.created_at.toMillis();
}

async function readAll(db: Pick<Db, 'list'>, uid: string, status?: MistakeStatus): Promise<Mistake[]> {
  const rows = await db.list(mistakesCollectionPath(uid), status ? { field: 'status', op: '==', value: status } : undefined);
  return rows.map((row) => MistakeSchema.parse(row.data) as Mistake).sort((a, b) => newestFirst(a, b) || (a.mistake_id < b.mistake_id ? 1 : -1));
}

/** API-16. */
export async function listMistakes(db: Pick<Db, 'list'>, uid: string, status?: MistakeStatus): Promise<MistakeView[]> {
  return (await readAll(db, uid, status)).map(toMistakeView);
}

/** API-19. 표준 JSON(형식 이름 + 내보낸 시각 + 실수 전체와 상태 이력). */
export async function exportMistakes(db: Pick<Db, 'list'>, uid: string, now: Date): Promise<MistakesExport> {
  const mistakes = await readAll(db, uid);
  return {
    format: 'onecall.mistakes.v1',
    exported_at: now.toISOString(),
    mistakes: mistakes.map((mistake) => ({
      ...toMistakeView(mistake),
      recent_events: mistake.recent_events.map((item) => ({
        at: item.at.toDate().toISOString(),
        call_id: item.call_id,
        from: item.from,
        to: item.to,
        trigger: item.trigger,
      })),
    })),
  };
}

/** API-20. */
export async function listAskedPhrases(db: Pick<Db, 'list'>, uid: string): Promise<AskedPhraseView[]> {
  const rows = await db.list(askedPhrasesCollectionPath(uid));
  return rows
    .map((row) => AskedPhraseSchema.parse(row.data) as AskedPhrase)
    .sort((a, b) => newestFirst(a, b) || (a.id < b.id ? 1 : -1))
    .map((item) => ({
      id: item.id,
      korean_text: item.korean_text,
      english_phrase: item.english_phrase,
      call_id: item.call_id,
      created_at: item.created_at.toDate().toISOString(),
    }));
}

export interface MistakeEdit {
  natural_phrase?: string;
  reason_ko?: string;
}

/** API-17. 없거나 남의 것이면 null(404). 트랜잭션으로 읽고 한 번 쓴다. */
export async function editMistake(db: Db, clock: Clock, uid: string, mistakeId: string, edit: MistakeEdit): Promise<MistakeView | null> {
  const path = mistakeDocPath(uid, mistakeId);
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (data === null) return null;
    const mistake = MistakeSchema.parse(data) as Mistake;
    if (mistake.uid !== uid) return null;
    const now = Timestamp.fromDate(clock.now());
    const patch: Partial<Mistake> = {
      ...(edit.natural_phrase !== undefined ? { natural_phrase: edit.natural_phrase } : {}),
      ...(edit.reason_ko !== undefined ? { reason_ko: edit.reason_ko } : {}),
      recent_events: [...mistake.recent_events, { at: now, call_id: null, from: mistake.status, to: mistake.status, trigger: 'user_edit' as const }].slice(-MAX_RECENT_EVENTS),
      updated_at: now,
    };
    txUpdateValidated(tx, MistakeSchema, path, patch);
    return toMistakeView({ ...mistake, ...patch });
  });
}

/** API-18. 없거나 남의 것이면 false(404). `dismissed`에서 다시 제외하면 409(`InvalidTransitionError`). */
export async function dismissMistake(db: Db, clock: Clock, uid: string, mistakeId: string): Promise<boolean> {
  const path = mistakeDocPath(uid, mistakeId);
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (data === null) return false;
    const mistake = MistakeSchema.parse(data) as Mistake;
    if (mistake.uid !== uid) return false;
    assertTransition('SM-2', mistake.status, 'dismissed');
    const now = Timestamp.fromDate(clock.now());
    txUpdateValidated(tx, MistakeSchema, path, {
      status: 'dismissed',
      unaided_retry: false,
      recent_events: [...mistake.recent_events, { at: now, call_id: null, from: mistake.status, to: 'dismissed', trigger: 'user_dismiss' as const }].slice(-MAX_RECENT_EVENTS),
      updated_at: now,
    });
    return true;
  });
}
