import type { Mistake, MistakeCategory, TranscriptTurn } from '../../../shared/types/entities.js';
import { findEvidenceTurn, normalizeForEvidence } from './identity.js';
import type { ReviewLlmItem } from './reviewLlm.js';

/**
 * 복기 LLM 항목을 신규 실수와 「물어본 표현」(`AskedPhrase`)으로 나눈다(설계서 §4.2·S3-2 규칙).
 *  - 영어 표현을 묻는 한국어 의문 발화는 `AskedPhrase`다. LLM이 `korean_fallback`으로 적어도 서버가 묻는 말 꼴이면 물어본 표현으로 옮긴다.
 *  - 영어 문장 속 한국어 대체는 `korean_fallback` 실수다.
 *  - 신규 실수는 중요도 순(LLM이 적은 순서) 최대 5개, 물어본 표현도 통화당 최대 5개. 넘치는 것은 버리고 건수만 로그에 남긴다.
 *  - 증거가 사용자 VERBATIM 발화에 없는 항목은 버린다(지어낸 실수 차단).
 *  - 「다시 말해 보기」에서 막힌 것은 새 `blocked` 실수로 만들지 않는다: 서버 주입 턴(`system_nudge`) 뒤 사용자 2턴 안의 `blocked`는 버린다.
 *  - 이미 있는 실수(제외한 `dismissed` 포함)와 원문이 같으면 새로 만들지 않는다.
 */

export const MAX_NEW_MISTAKES_PER_REVIEW = 5;
export const MAX_ASKED_PHRASES_PER_CALL = 5;
/** 주입 턴 뒤 이 수만큼의 사용자 턴은 「다시 말해 보기」 응답으로 본다. */
export const RETRIEVAL_RESPONSE_USER_TURNS = 2;

const ASKING_PATTERNS: readonly RegExp[] = [
  /영어로\s*(뭐|뭘|무엇|무슨|어떻게)/,
  /(뭐|뭘|어떻게)\s*(라고|말)[^\n]*영어/,
  /영어\s*(표현|단어)\s*(이|가)?\s*(뭐|뭘|무엇|있)/,
  /\bhow\s+(do|can|would)\s+(you|i)\s+say\b/i,
  /\bwhat\s+(is|'s)\s+.+\s+in\s+english\b/i,
];

/** 영어 표현을 묻는 의문 발화인가. */
export function isAskingForEnglish(text: string): boolean {
  return ASKING_PATTERNS.some((pattern) => pattern.test(text));
}

export interface NewMistakeCandidate {
  category: MistakeCategory;
  user_phrase: string;
  natural_phrase: string;
  reason_ko: string;
  evidence: string;
}

export interface AskedCandidate {
  korean_text: string;
  english_phrase: string;
}

export type DropReason = 'evidence_not_found' | 'retrieval_blocked' | 'known_mistake' | 'duplicate' | 'over_cap';

export interface SplitResult {
  mistakes: NewMistakeCandidate[];
  asked: AskedCandidate[];
  dropped: Record<DropReason, number>;
}

/** 서버 주입 턴 뒤 사용자 응답 턴들의 seq(「다시 말해 보기」 응답 구간). */
export function retrievalResponseSeqs(turns: readonly TranscriptTurn[]): Set<number> {
  const seqs = new Set<number>();
  let remaining = 0;
  for (const turn of turns) {
    if (turn.speaker === 'system_nudge') {
      remaining = RETRIEVAL_RESPONSE_USER_TURNS;
    } else if (turn.speaker === 'user' && remaining > 0) {
      seqs.add(turn.seq);
      remaining -= 1;
    }
  }
  return seqs;
}

export function splitReviewItems(
  items: readonly ReviewLlmItem[],
  turns: readonly TranscriptTurn[],
  existing: readonly Pick<Mistake, 'user_phrase'>[],
): SplitResult {
  const dropped: Record<DropReason, number> = { evidence_not_found: 0, retrieval_blocked: 0, known_mistake: 0, duplicate: 0, over_cap: 0 };
  const known = new Set(existing.map((mistake) => normalizeForEvidence(mistake.user_phrase)));
  const retrievalSeqs = retrievalResponseSeqs(turns);
  const mistakes: NewMistakeCandidate[] = [];
  const asked: AskedCandidate[] = [];
  const seenMistakes = new Set<string>();
  const seenAsked = new Set<string>();

  for (const item of items) {
    const evidenceTurn = findEvidenceTurn(turns, item.evidence);
    if (evidenceTurn === null) {
      dropped.evidence_not_found += 1;
      continue;
    }
    const asking = item.type === 'asked' || (item.type === 'korean_fallback' && isAskingForEnglish(item.user_phrase));
    if (asking) {
      const key = normalizeForEvidence(item.user_phrase);
      if (seenAsked.has(key)) {
        dropped.duplicate += 1;
      } else if (asked.length >= MAX_ASKED_PHRASES_PER_CALL) {
        dropped.over_cap += 1;
      } else {
        seenAsked.add(key);
        asked.push({ korean_text: item.user_phrase, english_phrase: item.natural_phrase });
      }
      continue;
    }
    const category = item.type as MistakeCategory;
    if (category === 'blocked' && retrievalSeqs.has(evidenceTurn.seq)) {
      dropped.retrieval_blocked += 1;
      continue;
    }
    const key = normalizeForEvidence(item.user_phrase);
    if (known.has(key)) {
      dropped.known_mistake += 1;
      continue;
    }
    if (seenMistakes.has(key)) {
      dropped.duplicate += 1;
      continue;
    }
    if (mistakes.length >= MAX_NEW_MISTAKES_PER_REVIEW) {
      dropped.over_cap += 1;
      continue;
    }
    seenMistakes.add(key);
    mistakes.push({ category, user_phrase: item.user_phrase, natural_phrase: item.natural_phrase, reason_ko: item.reason_ko, evidence: item.evidence });
  }
  return { mistakes, asked, dropped };
}
