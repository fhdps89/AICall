import type { Llm } from '../llm.js';

export interface MockLlmOptions {
  /** 기본: 글자 수를 4로 나눠 올림(결정론적). 시험이 임의 토큰 수를 주입할 때 바꾼다. */
  countTokens?: (req: { role: 'live'; text: string }) => number | Promise<number>;
}

/** 네트워크를 쓰지 않는 모의 Llm. countTokens 호출은 `countTokensCalls`에 남는다. */
export class MockLlm implements Llm {
  readonly countTokensCalls: Array<{ role: 'live'; text: string }> = [];
  private countTokensImpl: NonNullable<MockLlmOptions['countTokens']>;

  constructor(options: MockLlmOptions = {}) {
    this.countTokensImpl = options.countTokens ?? ((req) => Math.max(1, Math.ceil(req.text.length / 4)));
  }

  /** 이후 countTokens 결과를 바꾼다. */
  setCountTokens(impl: NonNullable<MockLlmOptions['countTokens']>): void {
    this.countTokensImpl = impl;
  }

  generateJson<T>(_req: Parameters<Llm['generateJson']>[0]): Promise<{ data: T; cost_usd: number }> {
    return Promise.reject(new Error('MockLlm.generateJson is not scripted in S2-1'));
  }

  chatWithTools(_req: Parameters<Llm['chatWithTools']>[0]): ReturnType<Llm['chatWithTools']> {
    return Promise.reject(new Error('MockLlm.chatWithTools is not scripted in S2-1'));
  }

  async countTokens(req: { role: 'live'; text: string }): Promise<number> {
    this.countTokensCalls.push({ role: req.role, text: req.text });
    return this.countTokensImpl(req);
  }
}
