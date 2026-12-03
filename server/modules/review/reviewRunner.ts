import type { Mistake, Transcript, TranscriptTurn } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import type { Llm } from '../../adapters/llm.js';
import type { VerbatimResult } from '../../adapters/stt.js';
import type { Db } from '../../lib/firestore.js';
import { MistakeSchema } from '../../lib/schema/index.js';
import type { LiveEntry } from '../call/audioBuffer.js';
import { userPosToCallMs, type UserTimeline } from '../call/materialMix.js';
import type { ReviewAnalysis } from './commit.js';
import { selectKnownMistakes } from './identity.js';
import { mistakesCollectionPath } from './paths.js';
import { runReviewLlm, type KnownMistake } from './reviewLlm.js';

/**
 * 복기 진입점. 순서: 전사 만들기(사용자 VERBATIM + AI Live 출력 + 서버 주입 턴, S3-1) → 복기 LLM 분석(`analyzeReview`, S3-2)
 * → 원자 커밋(`commit.ts`: `qualified` 판정, 실수 탐지·재발·졸업, `AskedPhrase`, `Progress` 누적, `reviewed` 전환).
 * `live_fallback` 전사나 사용자 발화가 없는 전사는 LLM을 부르지 않는다(실수 탐지·졸업 0건). 전사 본문은 로그에 쓰지 않는다.
 */

/** 이 이상 사용자 단어 사이가 비면 다른 발화(턴)로 나눈다. 에코 게이트로 AI가 말하는 동안은 프레임이 오지 않아 턴 경계가 이 틈으로 드러난다. */
export const USER_TURN_GAP_MS = 1500;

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

/** STT를 못 썼을 때(실패·사용자 음성 없음): Live가 적은 사용자 말과 AI 말을 그대로 싣는다. 이 전사로는 실수 탐지·졸업을 하지 않는다. */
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

/** 사용자 실수 전체(본인 경로). 복기 LLM 입력과 동일성 판정에 쓴다. 트랜잭션 밖의 읽기다(커밋 때 손댈 문서는 다시 읽는다). */
export async function listUserMistakes(db: Pick<Db, 'list'>, uid: string): Promise<Mistake[]> {
  const rows = await db.list(mistakesCollectionPath(uid));
  return rows.map((row) => MistakeSchema.parse(row.data) as Mistake);
}

function toKnown(mistake: Mistake): KnownMistake {
  return {
    mistake_id: mistake.mistake_id,
    user_phrase: mistake.user_phrase,
    natural_phrase: mistake.natural_phrase,
    category: mistake.category,
    status: mistake.status,
  };
}

/** 이 전사로 실수 탐지를 하는가: VERBATIM 전사이고 사용자 발화가 1턴 이상. */
export function shouldAnalyze(build: TranscriptBuild): boolean {
  return build.source === 'verbatim_stt' && build.userTurns > 0;
}

/**
 * 복기 LLM 분석. 입력은 전사 턴, 기존 실수(열린 실수 + 최근 졸업 + 제외한 실수), 이번 통화의 「다시 말해 보기」 대상.
 * `shouldAnalyze`가 거짓이면 null(LLM 호출 0회). LLM 형식 오류가 두 번이면 던진다.
 */
export async function analyzeReview(args: {
  db: Pick<Db, 'list'>;
  clock: Clock;
  llm: Pick<Llm, 'generateJson'>;
  uid: string;
  retrievalTargets: readonly string[];
  build: TranscriptBuild;
}): Promise<ReviewAnalysis | null> {
  if (!shouldAnalyze(args.build)) return null;
  const all = await listUserMistakes(args.db, args.uid);
  const known = selectKnownMistakes(all, args.clock.now()).map(toKnown);
  const byId = new Map(all.map((mistake) => [mistake.mistake_id, mistake]));
  const targets = args.retrievalTargets.flatMap((id) => {
    const mistake = byId.get(id);
    return mistake ? [toKnown(mistake)] : [];
  });
  const result = await runReviewLlm(args.llm, { turns: args.build.turns, knownMistakes: known, retrievalTargets: targets });
  return { output: result.output, cost_usd: result.cost_usd, knownMistakes: known };
}
