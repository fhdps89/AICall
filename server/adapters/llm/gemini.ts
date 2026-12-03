import type { GoogleGenAI } from '@google/genai';
import type { Llm } from '../llm.js';
import { COUNT_TOKENS_MODEL_ID } from '../models.js';

/** 시험에서 가짜로 갈아 끼울 수 있게 SDK의 쓰는 부분만 좁힌 모양. */
export type GeminiModelsClient = Pick<GoogleGenAI, 'models'>;

export class GeminiLlmError extends Error {
  readonly code = 'LLM_COUNT_TOKENS_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'GeminiLlmError';
  }
}

/** S2-1은 countTokens만 구현한다. 나머지 메서드는 후속 단계(S3·S4)에서 채운다. */
export class GeminiLlm implements Llm {
  constructor(private readonly ai: GeminiModelsClient) {}

  generateJson<T>(_req: Parameters<Llm['generateJson']>[0]): Promise<{ data: T; cost_usd: number }> {
    return Promise.reject(new Error('not implemented in S2-1'));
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
