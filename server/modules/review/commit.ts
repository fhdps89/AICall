import { Timestamp } from 'firebase-admin/firestore';
import type {
  AskedPhrase,
  CallSession,
  Mistake,
  MistakeEvent,
  MistakeEventTrigger,
  MistakeStatus,
  Plan,
  Progress,
  RetrievalResult,
  Transcript,
} from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertTransition, InvalidTransitionError, isQualified } from '../../domain/stateMachines.js';
import { assertOwnedKeys, txCreateValidated, txSetValidated, txUpdateValidated, type Db, type DbTransaction, type OwnedPatch } from '../../lib/firestore.js';
import { AskedPhraseSchema, CallSessionSchema, MistakeSchema, ProgressSchema, TranscriptSchema } from '../../lib/schema/index.js';
import { MAX_RECENT_EVENTS } from '../../lib/schema/mistake.js';
import { newUlid } from '../../lib/ulid.js';
import { callDocPath, transcriptDocPath } from '../call/paths.js';
import { splitReviewItems, type SplitResult } from './askedPhrases.js';
import { decideRetrieval, type RetrievalDecision } from './graduation.js';
import { verifyRepeats } from './identity.js';
import { createEmptyProgress, progressDocPath } from './progressDefaults.js';
import { askedPhraseDocPath, mistakeDocPath } from './paths.js';
import type { KnownMistake, ReviewLlmOutput } from './reviewLlm.js';
import type { TranscriptBuild } from './reviewRunner.js';

/**
 * 복기 원자 커밋(설계서 §5, S3-2). `runTransaction` 하나에서:
 *   읽기(전부 먼저): `CallSession` → 대상·재발 실수 → (정상 통화면) `Progress`·`Plan`(읽기만)
 *   쓰기: `CallSession` 복기 필드 + `Transcript` + `Mistake` 변경분·신규 + `AskedPhrase` + `Progress` 누적
 * `status === 'reviewed'`면 아무것도 쓰지 않는다(`reviews/run`과 `/end`가 동시에 와도 전환·집계는 한 번).
 * 모든 쓰기는 Zod strict 검증을 통과한 객체만 쓰고, 검증 실패는 던진다(삼키지 않는다). `Plan`은 `PlanTxReader`로 읽기만 한다.
 * 전사·실수 본문은 로그에 쓰지 않는다(호출자가 건수만 남긴다).
 */

type ReviewOwnedKeys = 'status' | 'qualified' | 'user_turns' | 'retrieval_missed' | 'retrieval_results' | 'review_cost_usd' | 'cost_usd';
const REVIEW_OWNED_KEYS: readonly ReviewOwnedKeys[] = [
  'status', 'qualified', 'user_turns', 'retrieval_missed', 'retrieval_results', 'review_cost_usd', 'cost_usd',
];

/** 복기 LLM 결과와 그때 LLM에 넣은 기존 실수(동일성 판정의 「알려진 ID」). */
export interface ReviewAnalysis {
  output: ReviewLlmOutput;
  cost_usd: number;
  knownMistakes: KnownMistake[];
}

export interface ReviewCommitInput {
  transcript: TranscriptBuild;
  /** 녹음·사용자 음성·AI 음성 어느 것이든 있었는가. 없으면 `qualified=false`. */
  hasMaterial: boolean;
  /** VERBATIM STT 원가. */
  sttCostUsd: number;
  /** 복기 LLM 결과. `live_fallback`이거나 사용자 발화가 없으면 null(실수 탐지·졸업 0건). */
  analysis: ReviewAnalysis | null;
}

/**
 * 트랜잭션 안에서 Plan을 읽기만 하는 함수(PlanModule이 준다, 운영은 `txReadPlan`). ReviewModule은 Plan 경로를 모르고 쓰지도 않는다.
 * 없으면 null.
 */
export type PlanReader = (tx: DbTransaction, uid: string, curriculumId: CallSession['curriculum_id']) => Promise<Pick<Plan, 'lessons_per_call'> | null>;

export interface ReviewCommitDeps {
  db: Db;
  clock: Clock;
  readPlan: PlanReader;
}

export interface ReviewCommitSummary {
  qualified: boolean;
  new_mistakes: number;
  asked_phrases: number;
  graduated: number;
  retry_unaided: number;
  back_to_lecture: number;
  not_elicited: number;
  repeats: number;
  promoted: number;
  dropped: SplitResult['dropped'];
  rejected_repeats: number;
}

export type ReviewCommitResult = ({ committed: true } & ReviewCommitSummary) | { committed: false };

export class ReviewDataError extends Error {
  readonly code = 'REVIEW_DATA_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'ReviewDataError';
  }
}

interface MistakeChange {
  mistake: Mistake;
  patch: Partial<Mistake>;
  events: MistakeEvent[];
}

function pushEvents(existing: readonly MistakeEvent[], added: readonly MistakeEvent[]): MistakeEvent[] {
  return [...existing, ...added].slice(-MAX_RECENT_EVENTS);
}

function event(at: Timestamp, callId: string, from: MistakeStatus | null, to: MistakeStatus, trigger: MistakeEventTrigger): MistakeEvent {
  return { at, call_id: callId, from, to, trigger };
}

async function readMistake(tx: DbTransaction, uid: string, mistakeId: string): Promise<Mistake | null> {
  const data = await tx.get(mistakeDocPath(uid, mistakeId));
  return data === null ? null : (MistakeSchema.parse(data) as Mistake);
}

export async function commitReview(
  deps: ReviewCommitDeps,
  uid: string,
  callId: string,
  input: ReviewCommitInput,
): Promise<ReviewCommitResult> {
  const { db, clock } = deps;
  const path = callDocPath(uid, callId);
  return db.runTransaction(async (tx) => {
    // ---- 읽기 ----
    const data = await tx.get(path);
    if (data === null) {
      throw new InvalidTransitionError('SM-1', null, 'reviewed');
    }
    const call = CallSessionSchema.parse(data) as CallSession;
    if (call.status === 'reviewed') {
      return { committed: false } as const;
    }
    assertTransition('SM-1', call.status, 'reviewed');
    const qualified = input.hasMaterial && isQualified({ duration_sec: call.duration_sec, status: call.status });
    const turns = input.transcript.turns;
    const detect = input.transcript.source === 'verbatim_stt' && input.analysis !== null;
    const analysis = detect ? input.analysis : null;

    const targetIds = [...new Set(call.retrieval_targets)];
    const knownIds = new Set(analysis?.knownMistakes.map((mistake) => mistake.mistake_id) ?? []);
    const repeats = analysis ? verifyRepeats(analysis.output.repeated, knownIds, turns) : { accepted: [], rejected: [] };
    const repeatIds = qualified ? repeats.accepted.map((item) => item.mistake_id).filter((id) => !targetIds.includes(id)) : [];

    const mistakes = new Map<string, Mistake>();
    for (const id of analysis ? [...targetIds, ...repeatIds] : []) {
      const mistake = await readMistake(tx, uid, id);
      if (mistake !== null && mistake.uid === uid) mistakes.set(id, mistake);
    }
    let progress: Progress | null = null;
    let lessonsPerCall = 0;
    if (qualified) {
      const progressData = await tx.get(progressDocPath(uid, call.curriculum_id));
      progress = progressData === null ? null : (ProgressSchema.parse(progressData) as Progress);
      const plan = await deps.readPlan(tx, uid, call.curriculum_id);
      if (plan === null) {
        throw new ReviewDataError('plan document is missing for the call curriculum');
      }
      lessonsPerCall = plan.lessons_per_call;
    }

    // ---- 판정(순수) ----
    const now = Timestamp.fromDate(clock.now());
    const changes: MistakeChange[] = [];
    const decisions: RetrievalDecision[] = [];
    if (analysis) {
      for (const id of targetIds) {
        const mistake = mistakes.get(id);
        if (!mistake) continue;
        const decision = decideRetrieval({
          mistake,
          llm: analysis.output.retrieval_results.find((result) => result.mistake_id === id),
          turns,
          qualified,
          transcriptSource: input.transcript.source,
        });
        decisions.push(decision);
        if (decision.transition) {
          const { from, to, unaided_retry, trigger } = decision.transition;
          assertTransition('SM-2', from, to, { qualified, unaided_retry_before: mistake.unaided_retry, unaided_retry_after: unaided_retry });
          changes.push({
            mistake,
            patch: {
              status: to,
              unaided_retry,
              last_tested_call_id: callId,
              last_tested_at: now,
              ...(to === 'graduated' ? { graduated_at: now } : {}),
            },
            events: [event(now, callId, from, to, trigger)],
          });
        }
      }
    }
    let promoted = 0;
    let repeatCount = 0;
    for (const id of repeatIds) {
      const mistake = mistakes.get(id);
      if (!mistake || mistake.status === 'dismissed') continue;
      repeatCount += 1;
      const patch: Partial<Mistake> = { repeat_count: mistake.repeat_count + 1, last_recurred_at: now };
      const events: MistakeEvent[] = [];
      if (mistake.status === 'graduated') {
        assertTransition('SM-2', 'graduated', 'due_lecture', { qualified });
        patch.status = 'due_lecture';
        patch.unaided_retry = false;
        events.push(event(now, callId, 'graduated', 'due_lecture', 'review_repeat'));
      } else {
        events.push(event(now, callId, mistake.status, mistake.status, 'review_repeat'));
      }
      if (mistake.origin === 'interrupted') {
        patch.origin = 'normal_call';
        promoted += 1;
        const status = patch.status ?? mistake.status;
        events.push(event(now, callId, status, status, 'review_promote'));
      }
      changes.push({ mistake, patch, events });
    }

    const split: SplitResult = analysis
      ? splitReviewItems(analysis.output.items, turns, analysis.knownMistakes)
      : { mistakes: [], asked: [], dropped: { evidence_not_found: 0, retrieval_blocked: 0, known_mistake: 0, duplicate: 0, over_cap: 0 } };

    const retrievalResults: RetrievalResult[] = decisions.map((decision) => decision.result);
    const retrievalMissed = decisions.some((decision) => decision.verdict === 'not_elicited');
    const reviewCost = analysis?.cost_usd ?? 0;

    // ---- 쓰기 ----
    const patch: OwnedPatch<CallSession, ReviewOwnedKeys> = {
      status: 'reviewed',
      qualified,
      user_turns: input.transcript.userTurns,
      retrieval_missed: retrievalMissed,
      retrieval_results: retrievalResults,
      review_cost_usd: reviewCost,
      cost_usd: call.live_cost_usd + input.sttCostUsd + reviewCost,
    };
    assertOwnedKeys(patch, REVIEW_OWNED_KEYS);
    txUpdateValidated(tx, CallSessionSchema, path, patch);
    const transcript: Transcript = { call_id: callId, source: input.transcript.source, turns, created_at: now };
    txCreateValidated(tx, TranscriptSchema, transcriptDocPath(uid, callId), transcript);

    for (const change of changes) {
      txUpdateValidated(tx, MistakeSchema, mistakeDocPath(uid, change.mistake.mistake_id), {
        ...change.patch,
        recent_events: pushEvents(change.mistake.recent_events, change.events),
        updated_at: now,
      });
    }
    const origin: Mistake['origin'] = qualified ? 'normal_call' : 'interrupted';
    for (const candidate of split.mistakes) {
      assertTransition('SM-2', null, 'due_lecture');
      const mistake: Mistake = {
        mistake_id: newUlid(clock),
        uid,
        category: candidate.category,
        user_phrase: candidate.user_phrase,
        natural_phrase: candidate.natural_phrase,
        reason_ko: candidate.reason_ko,
        origin,
        status: 'due_lecture',
        unaided_retry: false,
        repeat_count: 0,
        source_call_id: callId,
        last_tested_call_id: null,
        last_tested_at: null,
        last_recurred_at: null,
        graduated_at: null,
        last_lecture_date: null,
        recent_events: [event(now, callId, null, 'due_lecture', 'review_new')],
        created_at: now,
        updated_at: now,
      };
      txCreateValidated(tx, MistakeSchema, mistakeDocPath(uid, mistake.mistake_id), mistake);
    }
    for (const candidate of split.asked) {
      const asked: AskedPhrase = {
        id: newUlid(clock),
        korean_text: candidate.korean_text,
        english_phrase: candidate.english_phrase,
        call_id: callId,
        created_at: now,
      };
      txCreateValidated(tx, AskedPhraseSchema, askedPhraseDocPath(uid, asked.id), asked);
    }
    if (qualified) {
      const base = progress ?? createEmptyProgress(uid, call.curriculum_id, clock);
      const next: Progress = {
        ...base,
        completed_calls: base.completed_calls + 1,
        completed_lesson_count: base.completed_lesson_count + lessonsPerCall,
        last_normal_call_at: call.ended_at ?? now,
        updated_at: now,
      };
      txSetValidated(tx, ProgressSchema, progressDocPath(uid, call.curriculum_id), next);
    }

    const count = (verdict: RetrievalDecision['verdict']): number => decisions.filter((decision) => decision.verdict === verdict).length;
    return {
      committed: true,
      qualified,
      new_mistakes: split.mistakes.length,
      asked_phrases: split.asked.length,
      graduated: count('graduate'),
      retry_unaided: count('retry_unaided'),
      back_to_lecture: count('back_to_lecture'),
      not_elicited: count('not_elicited'),
      repeats: repeatCount,
      promoted,
      dropped: split.dropped,
      rejected_repeats: repeats.rejected.length,
    } as const;
  });
}
