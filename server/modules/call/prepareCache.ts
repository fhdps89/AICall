import { createHash } from 'node:crypto';
import type { CurriculumId } from '../../../shared/types/common.js';
import type { Mistake } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import type { BuiltInstruction } from '../../adapters/liveEngine.js';

/**
 * prepare 지시서 캐시(S5-2, API-09). 서버 메모리에만 둔다(Firestore에 쓰지 않는다).
 *  - 키 = 계산된 `next_lesson_index`(+마침 여부·유효 과 수)·Plan 기준점(`anchor_lesson_index`·`anchor_completed_calls`)·
 *    `lessons_per_call`·`completed_calls`·인출 대상 해시·목록(`curriculum_id`). 하나라도 바뀌면 키가 바뀐다.
 *  - 사용자마다 마지막 prepare 한 건만 둔다. 통화 시작(API-10) 때 최신 값으로 키를 다시 계산해 다르면 버리고 새로 조립한다.
 *  - 만료는 조회할 때 시각을 비교해 판정한다(타이머로 지우지 않는다). 나이 ≥ 10분이면 만료(경계 포함).
 */

/** prepare 캐시 유지 시간(§6.3 「prepare 캐시 10분」 [제안치]). */
export const PREPARE_CACHE_TTL_MS = 10 * 60 * 1000;

export interface PrepareKeyParts {
  curriculum_id: CurriculumId;
  /** `lessonPace.nextEffectiveLesson`이 계산한 이번 통화 과 위치. */
  next_lesson_index: number;
  /** 마지막 과까지 마쳤는지(`nextEffectiveLesson().completed`). 지시서 문구가 달라진다. */
  lesson_completed: boolean;
  /** 유효 과 수(목록이 바뀌면 지시서의 「n과 중 m과」가 달라진다). */
  lesson_count: number;
  /** 이번 통화 과 내용 해시(`title_en`·`goal_en`·`key_phrases_en`). 같은 자리에 다른 토픽이 들어오면 키가 바뀐다. */
  lesson_hash: string;
  anchor_lesson_index: number;
  anchor_completed_calls: number;
  lessons_per_call: number;
  completed_calls: number;
  /** `retrievalTargetsHash` 값. */
  targets_hash: string;
}

/** 이번 과 내용 해시. 토픽을 되돌리고 같은 자리에 다른 토픽을 넣었을 때 캐시를 무효화한다. */
export function lessonContentHash(lesson: { title_en: string; goal_en: string; key_phrases_en: readonly string[] }): string {
  const canonical = JSON.stringify([lesson.title_en, lesson.goal_en, lesson.key_phrases_en]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** 인출 대상 해시. 순서·id·지시서에 들어가는 영어 표현이 같으면 같은 값이다. 대상이 없으면 빈 목록의 해시. */
export function retrievalTargetsHash(targets: readonly Pick<Mistake, 'mistake_id' | 'natural_phrase'>[]): string {
  const canonical = JSON.stringify(targets.map((target) => [target.mistake_id, target.natural_phrase]));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** 캐시 키(sha256 hex). 필드 순서를 고정해 같은 입력이면 같은 키다. */
export function prepareCacheKey(parts: PrepareKeyParts): string {
  const canonical = JSON.stringify([
    parts.curriculum_id,
    parts.next_lesson_index,
    parts.lesson_completed,
    parts.lesson_count,
    parts.lesson_hash,
    parts.anchor_lesson_index,
    parts.anchor_completed_calls,
    parts.lessons_per_call,
    parts.completed_calls,
    parts.targets_hash,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface PreparedInstruction {
  key: string;
  parts: PrepareKeyParts;
  instruction: BuiltInstruction;
  targets: readonly Mistake[];
  /** 조립한 시각(ms, 주입된 Clock). */
  preparedMs: number;
}

/**
 * 조회 결과.
 *  - `hit`: 키가 같고 10분 안이다(그대로 쓴다).
 *  - `miss`: prepare가 없었다.
 *  - `expired`: 10분이 지났다(버렸다).
 *  - `stale`: 키가 다르다(기준점·속도·완료 수·대상·목록이 바뀜, 버렸다).
 */
export type PrepareLookup =
  | { status: 'hit'; entry: PreparedInstruction }
  | { status: 'miss' }
  | { status: 'expired' }
  | { status: 'stale' };

export class PrepareCache {
  private readonly entries = new Map<string, PreparedInstruction>();

  constructor(
    private readonly clock: Clock,
    private readonly ttlMs: number = PREPARE_CACHE_TTL_MS,
  ) {}

  private isExpired(entry: PreparedInstruction, nowMs: number): boolean {
    return nowMs - entry.preparedMs >= this.ttlMs;
  }

  /** 사용자 한 명의 prepare 결과를 넣는다(이전 것은 덮어쓴다). 넣는 김에 만료된 다른 사용자 항목도 시각 비교로 지운다. */
  put(uid: string, entry: PreparedInstruction): void {
    const nowMs = this.clock.now().getTime();
    for (const [otherUid, other] of this.entries) {
      if (this.isExpired(other, nowMs)) {
        this.entries.delete(otherUid);
      }
    }
    this.entries.set(uid, entry);
  }

  /** `key`(최신 값으로 계산한 키)로 찾는다. 만료·불일치면 그 자리에서 버린다. */
  lookup(uid: string, key: string): PrepareLookup {
    const entry = this.entries.get(uid);
    if (entry === undefined) {
      return { status: 'miss' };
    }
    if (this.isExpired(entry, this.clock.now().getTime())) {
      this.entries.delete(uid);
      return { status: 'expired' };
    }
    if (entry.key !== key) {
      this.entries.delete(uid);
      return { status: 'stale' };
    }
    return { status: 'hit', entry };
  }

  /** 들고 있는 항목 수(시험용). 만료 항목은 다음 `put`·`lookup` 때 지워진다. */
  get size(): number {
    return this.entries.size;
  }
}
