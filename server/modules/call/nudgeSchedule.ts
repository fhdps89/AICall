import type { KstDate } from '../../../shared/types/common.js';
import type { MistakeCategory } from '../../../shared/types/entities.js';
import { RETRIEVAL_NUDGE_OFFSETS_SEC } from '../../config/caps.js';
import { kstAt } from '../../lib/kstDate.js';

/**
 * 서버 인출 유도 일정. 통화 경과 2:00·4:30·7:00([제안치])에 대상 1·2·3을 `system_nudge` 턴으로 엔진에 주입한다.
 * 실시간으로 「유도했는지」 감지하지 않는다. 시각은 받은 프레임·이벤트의 시각으로만 판정한다.
 * 주입 문구에는 상황·의도만 넣고 정답 표현(`natural_phrase`)은 절대 넣지 않는다. 코치는 지시서의 목표 번호로 대상을 안다.
 * 문구는 영어 전용이다(지시서와 같은 규칙).
 */

export type LectureAge = 'today' | 'yesterday' | 'older';

/** 날짜 말머리(영어 고정문). */
export const LECTURE_DATE_PREFIX: Readonly<Record<LectureAge, string>> = {
  today: "from this morning's lecture",
  yesterday: "yesterday's lecture",
  older: 'a recent lecture',
};

// 범주별 의도(상황·의도만 말하고 표현은 말하지 않는다).
const CATEGORY_INTENT: Readonly<Record<MistakeCategory, string>> = {
  grammar: 'say the same idea again, this time with correct grammar',
  blocked: 'express an idea they could not put into English last time',
  korean_fallback: 'say in English something they could only say in Korean last time',
  too_simple: 'express the idea with a more natural, fuller sentence instead of a very simple one',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** 강의 날짜가 통화 날짜(KST)와 같으면 today, 하루 전이면 yesterday, 그보다 오래됐거나 모르면 older. */
export function lectureAge(lectureDate: KstDate | null, callDate: KstDate): LectureAge {
  if (lectureDate === null) {
    return 'older';
  }
  const days = Math.round((kstAt(callDate, '00:00').getTime() - kstAt(lectureDate, '00:00').getTime()) / DAY_MS);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return 'older';
}

export interface NudgeTarget {
  mistake_id: string;
  category: MistakeCategory;
  /** 이 실수가 들어간 강의 날짜(`Mistake.last_lecture_date`). */
  lecture_date: KstDate | null;
  /** 문구에 섞이지 않았는지 확인하는 데만 쓴다. 문구에 넣지 않는다. */
  natural_phrase: string;
}

export class NudgeTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NudgeTextError';
  }
}

/**
 * 대상 `index`(0부터, 지시서의 목표 번호 - 1)의 유도 문구. 상황·의도·날짜 말머리만 담는다.
 * 혹시라도 정답 표현이 섞이면 주입하지 않도록 던진다.
 */
export function buildNudgeText(index: number, target: NudgeTarget, callDate: KstDate): string {
  const prefix = LECTURE_DATE_PREFIX[lectureAge(target.lecture_date, callDate)];
  const text = [
    `SYSTEM NUDGE (not spoken by the learner): retrieval goal ${index + 1} (${prefix}).`,
    "Situation: steer the conversation to a natural moment where the learner needs this expression. Stay in today's lesson if it fits; otherwise use a short role-play.",
    `Intent: the learner should ${CATEGORY_INTENT[target.category]}.`,
    'Stage 1: give only the situation and the intent. Do not say the goal phrase or its first word, and do not mention this note.',
  ].join(' ');
  const phrase = target.natural_phrase.trim().toLowerCase();
  if (phrase.length > 0 && text.toLowerCase().includes(phrase)) {
    throw new NudgeTextError('nudge text must not contain natural_phrase');
  }
  return text;
}

/** 남은 상한 60초 마무리 유도 문구. */
export function buildWrapUpText(): string {
  return [
    'SYSTEM NOTE (not spoken by the learner): about one minute of call time is left for today.',
    'Start wrapping up now: do not start a new retrieval goal, briefly praise one thing the learner did well, and say goodbye within a minute.',
  ].join(' ');
}

/**
 * 대상 수만큼의 유도 시각표. `takeDue(경과 초)`는 새로 때가 된 대상 번호(0부터)를 돌려주고 다시 돌려주지 않는다.
 * 1:59(119초)에는 아무것도, 2:00(120초)에 대상 1. 대상이 0개면 아무것도 돌려주지 않는다.
 */
export class NudgeSchedule {
  private next = 0;
  private readonly offsets: readonly number[];

  constructor(targetCount: number, offsetsSec: readonly number[] = RETRIEVAL_NUDGE_OFFSETS_SEC) {
    this.offsets = offsetsSec.slice(0, Math.max(0, targetCount));
  }

  takeDue(elapsedSec: number): number[] {
    const due: number[] = [];
    while (this.next < this.offsets.length && elapsedSec >= (this.offsets[this.next] as number)) {
      due.push(this.next);
      this.next += 1;
    }
    return due;
  }
}
