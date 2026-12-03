import type { Mistake, MistakeEventTrigger, MistakeStatus, RetrievalResult, TranscriptTurn } from '../../../shared/types/entities.js';
import { judgeParrot } from '../../domain/parrot.js';
import { findEvidenceTurn } from './identity.js';
import type { ReviewLlmRetrieval } from './reviewLlm.js';

/**
 * 「다시 말해 보기」 졸업 판정(설계서 §4.2, SM-2). 순수 함수: 저장은 `commit.ts`가 한다.
 * 졸업(`due_call → graduated`) 조건, 전부 만족해야 한다:
 *   1) 통화가 정상 종료(`qualified=true`)
 *   2) 결과가 1단계 스스로 맞힘(`self_correct`, `stage=1`)
 *   3) `evidence`가 사용자 VERBATIM 발화에 실제로 있음
 *   4) 그 발화 직전 AI 3턴 + 서버 주입 턴(`system_nudge`) 전체와 `natural_phrase`의 Containment 유사도 < 0.8(대명사 정규화, `parrot.ts`)
 *   5) `Transcript.source = 'verbatim_stt'`
 * 그 밖의 결과:
 *   - `hinted_correct`(또는 1)·5)는 맞지만 2단계였거나 앵무새로 막힌 `self_correct`): `unaided_retry=false`면 `due_call` 유지 + `unaided_retry=true`,
 *     이미 `true`였으면 `due_lecture`(힌트 성공을 무한히 미루지 않는다).
 *   - `failed`: `due_lecture`.
 *   - `not_elicited`·결과 없음: `due_call` 유지, `retrieval_missed=true`, 교정률 분모 제외.
 *   - `self_correct`인데 증거가 전사에 없음: 맞혔다고 확인할 수 없어 이번 시도를 세지 않는다(상태 유지).
 *   - `qualified=false`·`live_fallback`: 이번 시도를 성공·실패로 세지 않는다(상태·`unaided_retry` 불변).
 * 강의·퀴즈는 이 함수를 부르지 않는다: 졸업은 복기의 「다시 말해 보기」 결과로만 일어난다.
 */

export type RetrievalVerdict =
  | 'graduate'
  | 'retry_unaided'
  | 'back_to_lecture'
  | 'not_elicited'
  | 'unverified'
  | 'not_counted';

export interface RetrievalDecision {
  mistake_id: string;
  verdict: RetrievalVerdict;
  /** `CallSession.retrieval_results`에 남길 값. */
  result: RetrievalResult;
  /** 상태 전이(없으면 null). `due_call → due_call`(unaided_retry 뒤집기)도 전이다. */
  transition: { from: MistakeStatus; to: MistakeStatus; unaided_retry: boolean; trigger: MistakeEventTrigger } | null;
  /** `last_tested_*`를 남기는가(정상 통화에서 실제로 시도한 경우). */
  tested: boolean;
  /** 앵무새 판정 결과(참고·로그용). 판정하지 않았으면 null. */
  similarity: number | null;
}

export interface DecideRetrievalInput {
  mistake: Pick<Mistake, 'mistake_id' | 'status' | 'unaided_retry' | 'natural_phrase'>;
  /** LLM 결과. 대상인데 결과가 없으면 undefined(= not_elicited). */
  llm: ReviewLlmRetrieval | undefined;
  turns: readonly TranscriptTurn[];
  qualified: boolean;
  transcriptSource: 'verbatim_stt' | 'live_fallback';
}

/** 앵무새 창: 증거 발화 직전 AI 3턴과 통화 전체의 서버 주입 턴. */
export function parrotWindow(turns: readonly TranscriptTurn[], evidenceSeq: number): { previousAiTurns: string[]; nudgeTurns: string[] } {
  const previousAiTurns = turns.filter((turn) => turn.speaker === 'ai' && turn.seq < evidenceSeq).map((turn) => turn.text);
  const nudgeTurns = turns.filter((turn) => turn.speaker === 'system_nudge').map((turn) => turn.text);
  return { previousAiTurns: previousAiTurns.slice(-3), nudgeTurns };
}

function stageOf(llm: ReviewLlmRetrieval): 1 | 2 | null {
  if (llm.outcome === 'not_elicited') return null;
  if (llm.outcome === 'self_correct') return llm.stage === 2 ? 2 : 1;
  return 2;
}

export function decideRetrieval(input: DecideRetrievalInput): RetrievalDecision {
  const { mistake, llm, turns } = input;
  const id = mistake.mistake_id;
  const base = { mistake_id: id, similarity: null as number | null };
  if (llm === undefined || llm.outcome === 'not_elicited') {
    return {
      ...base,
      verdict: 'not_elicited',
      result: { mistake_id: id, stage: null, outcome: 'not_elicited', evidence: '' },
      transition: null,
      tested: false,
    };
  }
  const result: RetrievalResult = { mistake_id: id, stage: stageOf(llm), outcome: llm.outcome, evidence: llm.evidence };
  if (!input.qualified || input.transcriptSource !== 'verbatim_stt' || mistake.status !== 'due_call') {
    return { ...base, verdict: 'not_counted', result, transition: null, tested: false };
  }

  let outcome = llm.outcome;
  let similarity: number | null = null;
  if (outcome === 'self_correct' || outcome === 'hinted_correct') {
    const evidenceTurn = findEvidenceTurn(turns, llm.evidence);
    if (evidenceTurn === null) {
      return { ...base, verdict: 'unverified', result, transition: null, tested: false };
    }
    if (outcome === 'self_correct') {
      const window = parrotWindow(turns, evidenceTurn.seq);
      const parrot = judgeParrot({ target: mistake.natural_phrase, ...window });
      similarity = parrot.similarity;
      // 2단계에서 맞혔거나 코치 말을 따라 한 것이면 스스로 맞힌 것이 아니다: 힌트 뒤 맞힘으로 본다.
      if (result.stage !== 1 || parrot.blocked) outcome = 'hinted_correct';
    }
  }

  if (outcome === 'self_correct') {
    return {
      mistake_id: id,
      similarity,
      verdict: 'graduate',
      result,
      transition: { from: 'due_call', to: 'graduated', unaided_retry: false, trigger: 'retrieval_stage1_pass' },
      tested: true,
    };
  }
  if (outcome === 'hinted_correct' && !mistake.unaided_retry) {
    return {
      mistake_id: id,
      similarity,
      verdict: 'retry_unaided',
      result,
      transition: { from: 'due_call', to: 'due_call', unaided_retry: true, trigger: 'retrieval_stage2_hint' },
      tested: true,
    };
  }
  return {
    mistake_id: id,
    similarity,
    verdict: 'back_to_lecture',
    result,
    transition: { from: 'due_call', to: 'due_lecture', unaided_retry: false, trigger: 'retrieval_fail' },
    tested: true,
  };
}
