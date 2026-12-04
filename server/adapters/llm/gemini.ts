import type { GoogleGenAI } from '@google/genai';
import type { Llm } from '../llm.js';
import { COUNT_TOKENS_MODEL_ID, PRICING_RATES, modelIdForRole } from '../models.js';

/** 시험에서 가짜로 갈아 끼울 수 있게 SDK의 쓰는 부분만 좁힌 모양. */
export type GeminiModelsClient = Pick<GoogleGenAI, 'models'>;

export class GeminiLlmError extends Error {
  constructor(
    message: string,
    readonly code: 'LLM_COUNT_TOKENS_FAILED' | 'LLM_GENERATE_FAILED' | 'LLM_INVALID_JSON' = 'LLM_COUNT_TOKENS_FAILED',
    options?: { cause?: unknown },
  ) {
    // 원래 오류는 `cause`로만 보존한다(메시지에는 오류 이름만, 프롬프트·응답 본문 없음). 강의 단계가 429·타임아웃을 가려낸다.
    super(message, options);
    this.name = 'GeminiLlmError';
  }
}

/** countTokens(S2-1)와 generateJson(S3-2, 복기). chatWithTools는 코치 단계에서 채운다. */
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

  chatWithTools(_req: Parameters<Llm['chatWithTools']>[0]): ReturnType<Llm['chatWithTools']> {
    return Promise.reject(new Error('not implemented in S2-1'));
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
