import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Mistake, TranscriptTurn } from '../../../shared/types/entities.js';
import type { Llm } from '../../adapters/llm.js';

/**
 * 복기 LLM(§3.4 `Llm.generateJson(role='review')`). 프롬프트는 `prompts/review.md`(S0-3 초안 기반, 골든셋 10건 육안 승인은 V2 실통화 뒤).
 * 모델 출력은 Zod strict로 검증하고, 형식이 틀리면 한 번 더 부른다. 그래도 틀리면 던진다(삼키지 않는다: 복기 재시도 경로로 간다).
 * 프롬프트·전사 본문은 로그에 쓰지 않는다.
 */

export const REVIEW_LLM_TIMEOUT_MS = 60_000;
/** 형식 오류 때 다시 부르는 횟수를 포함한 총 시도 수. */
export const REVIEW_LLM_ATTEMPTS = 2;
/** 모델이 너무 많이 돌려줄 때 받는 상한(서버 상한 5개는 뒤에서 따로 자른다). */
const MAX_RAW_ITEMS = 30;

export const ReviewItemTypeSchema = z.enum(['grammar', 'blocked', 'korean_fallback', 'too_simple', 'asked']);

export const ReviewLlmItemSchema = z
  .object({
    type: ReviewItemTypeSchema,
    user_phrase: z.string().min(1),
    natural_phrase: z.string().min(1),
    reason_ko: z.string(),
    evidence: z.string(),
  })
  .strict();

export const ReviewLlmRepeatSchema = z.object({ mistake_id: z.string().min(1), evidence: z.string() }).strict();

export const ReviewLlmRetrievalSchema = z
  .object({
    mistake_id: z.string().min(1),
    stage: z.union([z.literal(1), z.literal(2), z.null()]),
    outcome: z.enum(['self_correct', 'hinted_correct', 'failed', 'not_elicited']),
    evidence: z.string(),
  })
  .strict();

export const ReviewLlmOutputSchema = z
  .object({
    items: z.array(ReviewLlmItemSchema).max(MAX_RAW_ITEMS),
    repeated: z.array(ReviewLlmRepeatSchema).max(MAX_RAW_ITEMS),
    retrieval_results: z.array(ReviewLlmRetrievalSchema).max(MAX_RAW_ITEMS),
  })
  .strict();

export type ReviewLlmItem = z.infer<typeof ReviewLlmItemSchema>;
export type ReviewLlmRepeat = z.infer<typeof ReviewLlmRepeatSchema>;
export type ReviewLlmRetrieval = z.infer<typeof ReviewLlmRetrievalSchema>;
export type ReviewLlmOutput = z.infer<typeof ReviewLlmOutputSchema>;

export const EMPTY_REVIEW_OUTPUT: ReviewLlmOutput = { items: [], repeated: [], retrieval_results: [] };

export class ReviewLlmError extends Error {
  readonly code = 'REVIEW_LLM_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'ReviewLlmError';
  }
}

/** 복기 LLM에 넣는 기존 실수(열린 실수 + 최근 졸업 실수). */
export type KnownMistake = Pick<Mistake, 'mistake_id' | 'user_phrase' | 'natural_phrase' | 'category' | 'status'>;

export interface ReviewLlmInput {
  turns: readonly TranscriptTurn[];
  knownMistakes: readonly KnownMistake[];
  /** 이번 통화의 「다시 말해 보기」 대상(통화 시작 때 정한 `retrieval_targets` 순서). */
  retrievalTargets: readonly KnownMistake[];
}

function findPromptsDir(startDir: string): string {
  let dir = startDir;
  for (;;) {
    const candidate = path.join(dir, 'prompts');
    if (existsSync(path.join(candidate, 'review.md'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new ReviewLlmError('prompts/review.md not found');
    dir = parent;
  }
}

let cachedPrompt: string | undefined;

/** `prompts/review.md` 본문(맨 앞 HTML 주석 블록은 지운다). */
export function loadReviewPrompt(): string {
  if (cachedPrompt === undefined) {
    const dir = findPromptsDir(path.dirname(fileURLToPath(import.meta.url)));
    const raw = readFileSync(path.join(dir, 'review.md'), 'utf8').replace(/\r\n/g, '\n');
    const body = raw.replace(/<!--[\s\S]*?-->/g, '').trim();
    if (body.length === 0) throw new ReviewLlmError('prompts/review.md is empty');
    cachedPrompt = body;
  }
  return cachedPrompt;
}

/** 프롬프트 = 고정 규칙 + 입력 JSON(전사 턴, 기존 실수, 대상). */
export function buildReviewPrompt(input: ReviewLlmInput): string {
  const payload = {
    transcript: input.turns.map((turn) => ({ seq: turn.seq, speaker: turn.speaker, text: turn.text, pause_ms: turn.pause_ms })),
    known_mistakes: input.knownMistakes.map(toPromptMistake),
    retrieval_targets: input.retrievalTargets.map(toPromptMistake),
  };
  return `${loadReviewPrompt()}\n\n## 입력\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n`;
}

function toPromptMistake(mistake: KnownMistake): Record<string, string> {
  return {
    mistake_id: mistake.mistake_id,
    category: mistake.category,
    status: mistake.status,
    user_phrase: mistake.user_phrase,
    natural_phrase: mistake.natural_phrase,
  };
}

export interface ReviewLlmResult {
  output: ReviewLlmOutput;
  cost_usd: number;
  attempts: number;
}

/** 복기 LLM 호출. 스키마 거부면 다시 부른다(총 `REVIEW_LLM_ATTEMPTS`회). 원가는 모든 시도의 합이다. */
export async function runReviewLlm(llm: Pick<Llm, 'generateJson'>, input: ReviewLlmInput): Promise<ReviewLlmResult> {
  const prompt = buildReviewPrompt(input);
  let cost = 0;
  let lastFailure = 'schema';
  for (let attempt = 1; attempt <= REVIEW_LLM_ATTEMPTS; attempt += 1) {
    let response: { data: unknown; cost_usd: number };
    try {
      response = await llm.generateJson<unknown>({ role: 'review', prompt, schema: ReviewLlmOutputSchema, timeoutMs: REVIEW_LLM_TIMEOUT_MS });
    } catch (error) {
      // JSON이 아닌 응답·요청 실패도 한 번 더 부른다. 오류 본문은 싣지 않고 종류만 남긴다.
      lastFailure = error instanceof Error ? error.name : 'unknown';
      continue;
    }
    cost += Number.isFinite(response.cost_usd) && response.cost_usd > 0 ? response.cost_usd : 0;
    const parsed = ReviewLlmOutputSchema.safeParse(response.data);
    if (parsed.success) {
      return { output: parsed.data, cost_usd: cost, attempts: attempt };
    }
    lastFailure = 'schema';
  }
  throw new ReviewLlmError(`review output rejected after ${REVIEW_LLM_ATTEMPTS} attempts (last: ${lastFailure})`);
}
