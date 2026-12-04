import type { GoogleGenAI } from '@google/genai';
import type { CoachToolName, Llm } from '../llm.js';
import { COUNT_TOKENS_MODEL_ID, PRICING_RATES, modelIdForRole } from '../models.js';

/** 시험에서 가짜로 갈아 끼울 수 있게 SDK의 쓰는 부분만 좁힌 모양. */
export type GeminiModelsClient = Pick<GoogleGenAI, 'models'>;

export class GeminiLlmError extends Error {
  constructor(
    message: string,
    readonly code: 'LLM_COUNT_TOKENS_FAILED' | 'LLM_GENERATE_FAILED' | 'LLM_INVALID_JSON' | 'LLM_CHAT_FAILED' = 'LLM_COUNT_TOKENS_FAILED',
    options?: { cause?: unknown },
  ) {
    // 원래 오류는 `cause`로만 보존한다(메시지에는 오류 이름만, 프롬프트·응답 본문 없음). 강의 단계가 429·타임아웃을 가려낸다.
    super(message, options);
    this.name = 'GeminiLlmError';
  }
}

const PROGRESS_INTENT_ENUM = ['postpone', 'pull_forward', 'set_lesson', 'set_pace', 'undo'];
const PLAN_INTENT_ENUM = [...PROGRESS_INTENT_ENUM, 'add_topic'];
const PROPOSAL_PARAMETERS = {
  type: 'object',
  properties: {
    intent: { type: 'string', enum: PROGRESS_INTENT_ENUM, description: 'postpone | pull_forward(1-7 lessons once) | set_lesson | set_pace(1-3 per call) | undo' },
    days: { type: 'integer', description: 'pull_forward: lessons to skip ahead once (1-7). set_pace: lessons per call (1-3).' },
    lesson_number: { type: 'integer', description: 'set_lesson: 1-based lesson number shown to the user.' },
  },
  required: ['intent'],
};
const PLAN_CHANGE_PARAMETERS = {
  type: 'object',
  properties: {
    intent: {
      type: 'string',
      enum: PLAN_INTENT_ENUM,
      description: 'postpone | pull_forward(1-7 lessons once) | set_lesson | set_pace(1-3 per call) | undo | add_topic',
    },
    days: { type: 'integer', description: 'pull_forward: lessons to skip ahead once (1-7). set_pace: lessons per call (1-3).' },
    lesson_number: { type: 'integer', description: 'set_lesson: 1-based lesson number shown to the user.' },
    title_en: { type: 'string', description: 'add_topic: short English title for the custom topic (no Hangul).' },
    goal_en: { type: 'string', description: 'add_topic: concise English lesson goal (no Hangul).' },
    key_phrases_en: {
      type: 'array',
      items: { type: 'string' },
      description: 'add_topic: 1 to 5 English key phrases for the learner to practice (no Hangul).',
    },
  },
  required: ['intent'],
};

/**
 * 코치 도구 선언(제안·읽기 전용 4개). 쓰기 도구는 선언하지 않는다. 인자는 구조화 값만이고 적용 값·문구는 서버가 계산한다.
 * `propose_plan_change`는 `add_topic`과 진도 의도를, `propose_progress_adjust`는 진도 의도 5가지를 받는다.
 */
export const COACH_TOOL_DECLARATIONS: Readonly<Record<CoachToolName, { description: string; parametersJsonSchema: unknown }>> = {
  propose_plan_change: {
    description: 'Propose a change to the learner plan (including add_topic). Only creates a card; the user must approve it. Never applies anything.',
    parametersJsonSchema: PLAN_CHANGE_PARAMETERS,
  },
  propose_progress_adjust: {
    description: 'Propose a progress adjustment (postpone, pull forward, set lesson, set pace, undo). Only creates a card.',
    parametersJsonSchema: PROPOSAL_PARAMETERS,
  },
  get_progress: {
    description: 'Read the active list progress: next lesson number, lessons per call, completed calls.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  get_mistake_stats: {
    description: 'Read last-30-day mistake counts by type, graduation rate and an internal reference level (not shown to the user).',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
};

/** countTokens(S2-1)·generateJson(S3-2, 복기)·chatWithTools(S5b-1, 코치). */
export class GeminiLlm implements Llm {
  constructor(private readonly ai: GeminiModelsClient) {}

  /**
   * JSON 응답 한 번. 모델은 역할로 고른다(`models.ts`). 응답이 JSON이 아니면 `LLM_INVALID_JSON`으로 던진다.
   * 스키마 검증은 호출자가 한다(`schema`는 호출자의 Zod 스키마라 SDK에 넘기지 않는다). 프롬프트·응답 본문은 오류 메시지에 싣지 않는다.
   */
  async generateJson<T>(req: Parameters<Llm['generateJson']>[0]): Promise<{ data: T; cost_usd: number }> {
    let response;
    try {
      response = await this.ai.models.generateContent({
        model: modelIdForRole(req.role),
        contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
        config: { responseMimeType: 'application/json', temperature: 0, abortSignal: AbortSignal.timeout(req.timeoutMs) },
      });
    } catch (error) {
      throw new GeminiLlmError(`generateJson request failed: ${error instanceof Error ? error.name : 'unknown'}`, 'LLM_GENERATE_FAILED', { cause: error });
    }
    const usage = response.usageMetadata;
    const inTokens = usage?.promptTokenCount ?? 0;
    const outTokens = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
    const cost = (inTokens * PRICING_RATES.textInPer1M + outTokens * PRICING_RATES.textOutPer1M) / 1_000_000;
    let data: unknown;
    try {
      data = JSON.parse(response.text ?? '');
    } catch {
      throw new GeminiLlmError('generateJson response was not JSON', 'LLM_INVALID_JSON');
    }
    return { data: data as T, cost_usd: cost };
  }

  /**
   * 코치 함수 호출 한 번(역할 `coach`). 도구는 요청한 이름만 선언한다. 앞 회차 읽기 도구 결과(`toolResults`)는
   * 모델의 functionCall과 우리 functionResponse 쌍으로 대화 끝에 붙인다. 프롬프트·응답 본문은 오류 메시지에 싣지 않는다.
   */
  async chatWithTools(req: Parameters<Llm['chatWithTools']>[0]): ReturnType<Llm['chatWithTools']> {
    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = req.messages.map((m) => ({
      role: m.role === 'coach' ? 'model' : 'user',
      parts: [{ text: m.text }],
    }));
    if (req.toolResults && req.toolResults.length > 0) {
      contents.push({ role: 'model', parts: req.toolResults.map((r) => ({ functionCall: { name: r.name, args: r.args ?? {} } })) });
      contents.push({ role: 'user', parts: req.toolResults.map((r) => ({ functionResponse: { name: r.name, response: { result: r.result } } })) });
    }
    let response;
    try {
      response = await this.ai.models.generateContent({
        model: modelIdForRole(req.role),
        contents,
        config: {
          temperature: 0.3,
          ...(req.system ? { systemInstruction: req.system } : {}),
          tools: [{ functionDeclarations: req.tools.map((name) => ({ name, ...COACH_TOOL_DECLARATIONS[name] })) }],
          abortSignal: AbortSignal.timeout(30_000),
        },
      });
    } catch (error) {
      throw new GeminiLlmError(`chatWithTools request failed: ${error instanceof Error ? error.name : 'unknown'}`, 'LLM_CHAT_FAILED', { cause: error });
    }
    const usage = response.usageMetadata;
    const inTokens = usage?.promptTokenCount ?? 0;
    const outTokens = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
    const cost = (inTokens * PRICING_RATES.textInPer1M + outTokens * PRICING_RATES.textOutPer1M) / 1_000_000;
    const allowed = new Set<string>(req.tools);
    const toolCalls = (response.functionCalls ?? [])
      .filter((call) => typeof call.name === 'string' && allowed.has(call.name))
      .map((call) => ({ name: call.name as CoachToolName, args: call.args ?? {} }));
    return { text: response.text ?? '', toolCalls, cost_usd: cost };
  }

  async countTokens(req: { role: 'live'; text: string }): Promise<number> {
    const response = await this.ai.models.countTokens({
      model: COUNT_TOKENS_MODEL_ID,
      contents: [{ role: 'user', parts: [{ text: req.text }] }],
    });
    const total = response.totalTokens;
    if (typeof total !== 'number' || !Number.isInteger(total) || total <= 0) {
      throw new GeminiLlmError('countTokens returned no usable totalTokens');
    }
    return total;
  }
}
