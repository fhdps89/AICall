import { z } from 'zod';
import type { Mistake, QuizItem } from '../../../shared/types/entities.js';
import { classifyLlmTransient, type Llm } from '../../adapters/llm.js';
import { LECTURE_QUIZ_MAX } from '../../config/caps.js';
import { LectureLlmError, LectureLlmTransientError, loadLecturePrompt, sanitizeSpoken } from './prompts.js';
import { LECTURE_LLM_ATTEMPTS, LECTURE_LLM_TIMEOUT_MS } from './script.js';

/**
 * 퀴즈 단계(설계서 §8): 인출 확인 1~3문항. 업로드보다 먼저 만들어, 퀴즈 실패로 업로드된 파일만 남는 일을 막는다.
 * 정답 `expected_phrase`는 실수의 `natural_phrase`(서버 값)다. 모델은 질문만 쓴다.
 */

export const LectureQuizOutputSchema = z
  .object({
    items: z
      .array(z.object({ mistake_id: z.string().min(1), prompt_ko: z.string().min(1).max(500) }).strict())
      .min(1)
      .max(LECTURE_QUIZ_MAX),
  })
  .strict();

export function buildQuizPrompt(mistakes: readonly Mistake[]): string {
  const payload = {
    max_items: Math.min(LECTURE_QUIZ_MAX, mistakes.length),
    items: mistakes.map((mistake) => ({ mistake_id: mistake.mistake_id, user_phrase: mistake.user_phrase, natural_phrase: mistake.natural_phrase })),
  };
  return `${loadLecturePrompt('lecture_quiz.md')}\n\n## 입력\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n`;
}

/** 모델 출력 → QuizItem. 모르는 id·중복·빈 질문이면 거부(null). 입력 순서로 정렬한다. */
export function toQuizItems(output: z.infer<typeof LectureQuizOutputSchema>, mistakes: readonly Mistake[]): QuizItem[] | null {
  const order = new Map(mistakes.map((mistake, index) => [mistake.mistake_id, index]));
  const seen = new Set<string>();
  const items: Array<QuizItem & { order: number }> = [];
  for (const item of output.items) {
    const index = order.get(item.mistake_id);
    if (index === undefined || seen.has(item.mistake_id)) return null;
    seen.add(item.mistake_id);
    const prompt = sanitizeSpoken(item.prompt_ko);
    if (prompt.length === 0) return null;
    items.push({ mistake_id: item.mistake_id, prompt_ko: prompt, expected_phrase: (mistakes[index] as Mistake).natural_phrase, order: index });
  }
  if (items.length < 1 || items.length > Math.min(LECTURE_QUIZ_MAX, mistakes.length)) return null;
  return items.sort((a, b) => a.order - b.order).map(({ order: _order, ...item }) => item);
}

export async function generateQuiz(llm: Pick<Llm, 'generateJson'>, mistakes: readonly Mistake[]): Promise<{ quiz_items: QuizItem[]; cost_usd: number }> {
  const prompt = buildQuizPrompt(mistakes);
  let cost = 0;
  let lastFailure = 'schema';
  for (let attempt = 1; attempt <= LECTURE_LLM_ATTEMPTS; attempt += 1) {
    let response: { data: unknown; cost_usd: number };
    try {
      response = await llm.generateJson<unknown>({ role: 'lecture_quiz', prompt, schema: LectureQuizOutputSchema, timeoutMs: LECTURE_LLM_TIMEOUT_MS });
    } catch (error) {
      const transient = classifyLlmTransient(error);
      if (transient !== null) throw new LectureLlmTransientError(transient);
      lastFailure = error instanceof Error ? error.name : 'unknown';
      continue;
    }
    cost += Number.isFinite(response.cost_usd) && response.cost_usd > 0 ? response.cost_usd : 0;
    const parsed = LectureQuizOutputSchema.safeParse(response.data);
    const items = parsed.success ? toQuizItems(parsed.data, mistakes) : null;
    if (items !== null) return { quiz_items: items, cost_usd: cost };
    lastFailure = parsed.success ? 'validation' : 'schema';
  }
  throw new LectureLlmError('QUIZ_FAILED', `lecture quiz rejected after ${LECTURE_LLM_ATTEMPTS} attempts (last: ${lastFailure})`);
}
