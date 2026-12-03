import { Timestamp } from 'firebase-admin/firestore';
import type { CallSession, Transcript, TranscriptTurn } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import type { VerbatimResult } from '../../adapters/stt.js';
import { assertTransition, InvalidTransitionError, isQualified } from '../../domain/stateMachines.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { CallSessionSchema, TranscriptSchema } from '../../lib/schema/index.js';
import type { LiveEntry } from '../call/audioBuffer.js';
import { userPosToCallMs, type UserTimeline } from '../call/materialMix.js';
import { callDocPath, transcriptDocPath } from '../call/paths.js';

/**
 * 복기 진입점(S3-1 최소 구현). 실수 판정(`S3-2`)은 아직 없다: 이 단계는 전사(사용자 VERBATIM + AI Live 출력 + 서버 주입 턴)를 만들고,
 * `qualified`를 판정하고, `ended`/`ended_interrupted` → `reviewed`로 실수 0건 커밋한다. `Progress`·`Mistake`·`Plan`은 쓰지 않는다.
 * 전사 본문은 로그에 쓰지 않는다.
 */

/** 이 이상 사용자 단어 사이가 비면 다른 발화(턴)로 나눈다. 에코 게이트로 AI가 말하는 동안은 프레임이 오지 않아 턴 경계가 이 틈으로 드러난다. */
export const USER_TURN_GAP_MS = 1500;

type ReviewOwnedKeys = 'status' | 'qualified' | 'user_turns' | 'retrieval_missed' | 'retrieval_results' | 'review_cost_usd' | 'cost_usd';
const REVIEW_OWNED_KEYS: readonly ReviewOwnedKeys[] = [
  'status', 'qualified', 'user_turns', 'retrieval_missed', 'retrieval_results', 'review_cost_usd', 'cost_usd',
];

export interface TranscriptBuild {
  source: Transcript['source'];
  turns: TranscriptTurn[];
  userTurns: number;
}

interface DraftTurn {
  speaker: TranscriptTurn['speaker'];
  source: TranscriptTurn['source'];
  text: string;
  offset_ms: number;
  pause_ms: number;
}

function sortAndNumber(drafts: DraftTurn[]): TranscriptTurn[] {
  return drafts
    .map((draft, index) => ({ draft, index }))
    .sort((a, b) => a.draft.offset_ms - b.draft.offset_ms || a.index - b.index)
    .map(({ draft }, seq) => ({ seq, ...draft }));
}

/** Live의 AI 출력 조각과 서버 주입 턴. `liveShiftMs`는 이미 live 시작 기준 ms라 그대로 쓴다. */
function nonUserDrafts(live: readonly LiveEntry[]): DraftTurn[] {
  const drafts: DraftTurn[] = [];
  let open: DraftTurn | null = null;
  for (const entry of live) {
    if (entry.kind === 'injected') {
      open = null;
      drafts.push({ speaker: 'system_nudge', source: 'server', text: entry.text, offset_ms: entry.offset_ms, pause_ms: 0 });
    } else if (entry.speaker === 'ai') {
      if (open) {
        open.text = `${open.text}${open.text.endsWith(' ') || entry.text.startsWith(' ') ? '' : ' '}${entry.text}`.trim();
      } else {
        open = { speaker: 'ai', source: 'live_output', text: entry.text.trim(), offset_ms: entry.offset_ms, pause_ms: 0 };
        drafts.push(open);
      }
    } else {
      open = null;
    }
  }
  return drafts.filter((draft) => draft.text !== '');
}

/**
 * VERBATIM 결과로 전사를 만든다. 사용자 단어는 사용자 PCM 안의 시각이라, 프레임을 받은 시각 표(`timeline`)로 통화 시각으로 되돌린 뒤
 * live 시작 기준 `offset_ms`로 바꾼다. `pause_ms`는 같은 발화 앞 단어와의 틈이 아니라 직전 사용자 단어가 끝난 뒤 이 발화가 시작되기까지의 틈이다.
 */
export function buildVerbatimTranscript(args: {
  result: VerbatimResult;
  timeline: UserTimeline;
  live: readonly LiveEntry[];
  /** live 시작이 `started_at`보다 늦은 만큼(ms). 사용자 PCM 시각표는 `started_at` 기준이다. */
  liveShiftMs: number;
}): TranscriptBuild {
  const drafts = nonUserDrafts(args.live);
  let current: { words: string[]; startMs: number; endMs: number } | null = null;
  let previousEndMs: number | null = null;
  let userTurns = 0;
  const flush = (): void => {
    if (!current) return;
    const pause = previousEndMs === null ? 0 : Math.max(0, current.startMs - previousEndMs);
    drafts.push({
      speaker: 'user',
      source: 'verbatim_stt',
      text: current.words.join(' '),
      offset_ms: Math.max(0, current.startMs - args.liveShiftMs),
      pause_ms: pause,
    });
    userTurns += 1;
    previousEndMs = current.endMs;
    current = null;
  };
  for (const word of args.result.words) {
    const startMs = userPosToCallMs(args.timeline, word.start_ms);
    const endMs = userPosToCallMs(args.timeline, word.end_ms);
    if (current && startMs - current.endMs > USER_TURN_GAP_MS) flush();
    if (current) {
      current.words.push(word.text);
      current.endMs = endMs;
    } else {
      current = { words: [word.text], startMs, endMs };
    }
  }
  flush();
  return { source: 'verbatim_stt', turns: sortAndNumber(drafts), userTurns };
}

/** STT를 못 썼을 때(실패·사용자 음성 없음): Live가 적은 사용자 말과 AI 말을 그대로 싣는다. 이 전사로는 실수 탐지·졸업을 하지 않는다(S3-2). */
export function buildFallbackTranscript(live: readonly LiveEntry[]): TranscriptBuild {
  const drafts = nonUserDrafts(live);
  let userTurns = 0;
  for (const entry of live) {
    if (entry.kind === 'live' && entry.speaker === 'user' && entry.text.trim() !== '') {
      drafts.push({ speaker: 'user', source: 'live_output', text: entry.text.trim(), offset_ms: entry.offset_ms, pause_ms: 0 });
      userTurns += 1;
    }
  }
  return { source: 'live_fallback', turns: sortAndNumber(drafts), userTurns };
}

export interface ReviewCommitInput {
  transcript: TranscriptBuild;
  /** 녹음·사용자 음성·AI 음성 어느 것이든 있었는가. 없으면 `qualified=false`. */
  hasMaterial: boolean;
  reviewCostUsd: number;
}

export type ReviewCommitResult = { committed: true; qualified: boolean } | { committed: false };

/**
 * 복기 원자 커밋. 트랜잭션 안에서 `status`가 `ended`/`ended_interrupted`인지 읽고 확인한 뒤 통화 복기 필드와 전사를 한 번에 쓴다.
 * 이미 `reviewed`면 아무것도 쓰지 않고 `committed:false`(`reviews/run`과 `/end`가 동시에 와도 전환은 한 번이다).
 */
export async function commitReview(db: Db, clock: Clock, uid: string, callId: string, input: ReviewCommitInput): Promise<ReviewCommitResult> {
  const path = callDocPath(uid, callId);
  return db.runTransaction(async (tx) => {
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
    const patch: OwnedPatch<CallSession, ReviewOwnedKeys> = {
      status: 'reviewed',
      qualified,
      user_turns: input.transcript.userTurns,
      retrieval_missed: false,
      retrieval_results: [],
      review_cost_usd: input.reviewCostUsd,
      cost_usd: call.live_cost_usd + input.reviewCostUsd,
    };
    assertOwnedKeys(patch, REVIEW_OWNED_KEYS);
    txUpdateValidated(tx, CallSessionSchema, path, patch);
    const transcript: Transcript = {
      call_id: callId,
      source: input.transcript.source,
      turns: input.transcript.turns,
      created_at: Timestamp.fromDate(clock.now()),
    };
    txCreateValidated(tx, TranscriptSchema, transcriptDocPath(uid, callId), transcript);
    return { committed: true, qualified } as const;
  });
}
