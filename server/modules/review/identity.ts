import type { Mistake, TranscriptTurn } from '../../../shared/types/entities.js';
import type { ReviewLlmRepeat } from './reviewLlm.js';

/**
 * 동일성 판정(설계서 §4.2). 복기 LLM이 지목한 재발(`repeated`)은 서버가 두 가지를 대조한 뒤에만 받는다.
 *  1) `mistake_id`가 LLM에 넣어 준 기존 실수 목록에 있는 ID다(모르는 ID 거부).
 *  2) `evidence`가 사용자 VERBATIM 발화(`speaker='user'`, `source='verbatim_stt'`) 하나에 실제로 들어 있다(없는 증거 거부).
 * 대조는 대소문자·문장부호·공백 차이만 무시한다(낱말은 바꾸지 않는다).
 */

/** 비교용 정규화: 소문자, 곧은 따옴표, 문장부호 → 공백, 공백 하나로. 한글·숫자는 그대로. */
export function normalizeForEvidence(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .replace(/'/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 사용자 VERBATIM 턴만. `live_output` 사용자 턴(Live 전사)은 증거가 될 수 없다. */
export function userVerbatimTurns(turns: readonly TranscriptTurn[]): TranscriptTurn[] {
  return turns.filter((turn) => turn.speaker === 'user' && turn.source === 'verbatim_stt');
}

/** `evidence`가 들어 있는 첫 사용자 VERBATIM 턴. 낱말 경계 기준 부분 일치. 빈 증거는 없음(null). */
export function findEvidenceTurn(turns: readonly TranscriptTurn[], evidence: string): TranscriptTurn | null {
  const needle = normalizeForEvidence(evidence);
  if (needle === '') return null;
  for (const turn of userVerbatimTurns(turns)) {
    const hay = ` ${normalizeForEvidence(turn.text)} `;
    if (hay.includes(` ${needle} `)) return turn;
  }
  return null;
}

export function evidenceInUserVerbatim(turns: readonly TranscriptTurn[], evidence: string): boolean {
  return findEvidenceTurn(turns, evidence) !== null;
}

export type RepeatRejection = 'unknown_id' | 'evidence_not_found' | 'duplicate';

export interface VerifiedRepeats {
  accepted: Array<{ mistake_id: string; evidence: string }>;
  rejected: Array<{ reason: RepeatRejection }>;
}

/** 재발 지목 검증. 같은 ID를 두 번 지목하면 처음 것만 받는다. */
export function verifyRepeats(
  repeated: readonly ReviewLlmRepeat[],
  knownIds: ReadonlySet<string>,
  turns: readonly TranscriptTurn[],
): VerifiedRepeats {
  const accepted: VerifiedRepeats['accepted'] = [];
  const rejected: VerifiedRepeats['rejected'] = [];
  const seen = new Set<string>();
  for (const item of repeated) {
    if (!knownIds.has(item.mistake_id)) {
      rejected.push({ reason: 'unknown_id' });
    } else if (!evidenceInUserVerbatim(turns, item.evidence)) {
      rejected.push({ reason: 'evidence_not_found' });
    } else if (seen.has(item.mistake_id)) {
      rejected.push({ reason: 'duplicate' });
    } else {
      seen.add(item.mistake_id);
      accepted.push({ mistake_id: item.mistake_id, evidence: item.evidence });
    }
  }
  return { accepted, rejected };
}

/** 최근 졸업 실수로 LLM에 넣는 기간. */
export const RECENT_GRADUATED_DAYS = 30;

/**
 * 복기 LLM에 넣을 기존 실수: 열린 실수(`due_lecture`·`due_call`) + 최근 30일 안에 졸업한 실수.
 * `dismissed`도 넣는다: 같은 오탐이 다시 나왔을 때 새 실수를 만들지 않도록 LLM이 재발로 지목하게 하고, 서버는 그 지목을 상태 변경 없이 버린다.
 */
export function selectKnownMistakes(mistakes: readonly Mistake[], now: Date): Mistake[] {
  const sinceMs = now.getTime() - RECENT_GRADUATED_DAYS * 24 * 60 * 60 * 1000;
  return mistakes.filter((mistake) => {
    if (mistake.status === 'graduated') {
      return mistake.graduated_at !== null && mistake.graduated_at.toMillis() >= sinceMs;
    }
    return true;
  });
}
