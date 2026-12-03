import { Timestamp } from 'firebase-admin/firestore';
import type { AskedPhrase, CallSession, Mistake, Progress, TranscriptTurn } from '../../shared/types/entities.js';
import type { Db } from '../../server/lib/firestore.js';
import { AskedPhraseSchema, MistakeSchema, PlanSchema, ProgressSchema } from '../../server/lib/schema/index.js';
import { planDocPath } from '../../server/modules/plan/defaults.js';
import { txReadPlan } from '../../server/modules/plan/read.js';
import { commitReview, type ReviewAnalysis, type ReviewCommitResult } from '../../server/modules/review/commit.js';
import { askedPhrasesCollectionPath, mistakesCollectionPath } from '../../server/modules/review/paths.js';
import { progressDocPath } from '../../server/modules/review/progressDefaults.js';
import type { KnownMistake, ReviewLlmOutput } from '../../server/modules/review/reviewLlm.js';
import type { TranscriptBuild } from '../../server/modules/review/reviewRunner.js';
import { seedCall } from './callFixtures.js';
import type { TestEnv } from './createTestEnv.js';

/** 합성 전사 턴(시험용 고정 문장만 쓴다. 골든셋 원문·전사는 쓰지 않는다). */
export function turns(...items: Array<[TranscriptTurn['speaker'], string]>): TranscriptTurn[] {
  return items.map(([speaker, text], seq) => ({
    seq,
    speaker,
    source: speaker === 'user' ? 'verbatim_stt' : speaker === 'ai' ? 'live_output' : 'server',
    text,
    offset_ms: seq * 1000,
    pause_ms: 0,
  }));
}

export function verbatim(list: TranscriptTurn[]): TranscriptBuild {
  return { source: 'verbatim_stt', turns: list, userTurns: list.filter((turn) => turn.speaker === 'user').length };
}

export function fallback(list: TranscriptTurn[]): TranscriptBuild {
  return {
    source: 'live_fallback',
    turns: list.map((turn) => ({ ...turn, source: turn.speaker === 'user' ? 'live_output' : turn.source })),
    userTurns: list.filter((turn) => turn.speaker === 'user').length,
  };
}

export function output(partial: Partial<ReviewLlmOutput> = {}): ReviewLlmOutput {
  return { items: [], repeated: [], retrieval_results: [], ...partial };
}

export function known(...mistakes: Mistake[]): KnownMistake[] {
  return mistakes.map((m) => ({ mistake_id: m.mistake_id, user_phrase: m.user_phrase, natural_phrase: m.natural_phrase, category: m.category, status: m.status }));
}

/** 복기 대기 통화(기본: 정상 종료 200초). */
export async function seedReviewableCall(env: TestEnv, uid: string, overrides: Partial<CallSession> = {}): Promise<CallSession> {
  const startedAt = Timestamp.fromDate(env.clock.now());
  return seedCall(env, uid, {
    status: 'ended',
    end_reason: 'user_hangup',
    started_at: startedAt,
    ended_at: Timestamp.fromMillis(startedAt.toMillis() + 200_000),
    duration_sec: 200,
    live_cost_usd: 0.01,
    ...overrides,
  });
}

export async function commit(
  env: TestEnv,
  uid: string,
  callId: string,
  args: { build: TranscriptBuild; analysis?: ReviewAnalysis | null; hasMaterial?: boolean; sttCostUsd?: number; db?: Db },
): Promise<ReviewCommitResult> {
  return commitReview({ db: args.db ?? env.store, clock: env.clock, readPlan: txReadPlan }, uid, callId, {
    transcript: args.build,
    hasMaterial: args.hasMaterial ?? true,
    sttCostUsd: args.sttCostUsd ?? 0,
    analysis: args.analysis === undefined ? null : args.analysis,
  });
}

export async function mistakesOf(env: TestEnv, uid: string): Promise<Mistake[]> {
  return (await env.store.list(mistakesCollectionPath(uid))).map((row) => MistakeSchema.parse(row.data) as Mistake);
}

export async function mistakeOf(env: TestEnv, uid: string, id: string): Promise<Mistake> {
  return MistakeSchema.parse(env.store.peek(`${mistakesCollectionPath(uid)}/${id}`)) as Mistake;
}

export async function askedOf(env: TestEnv, uid: string): Promise<AskedPhrase[]> {
  return (await env.store.list(askedPhrasesCollectionPath(uid))).map((row) => AskedPhraseSchema.parse(row.data) as AskedPhrase);
}

export function progressOf(env: TestEnv, uid: string): Progress {
  return ProgressSchema.parse(env.store.peek(progressDocPath(uid, 'us_travel'))) as Progress;
}

export async function setLessonsPerCall(env: TestEnv, uid: string, lessons: 1 | 2 | 3): Promise<void> {
  const path = planDocPath(uid, 'us_travel');
  const plan = PlanSchema.parse(env.store.peek(path));
  await env.store.set(path, { ...plan, lessons_per_call: lessons });
}
