import type { Llm } from '../llm.js';

export type GenerateJsonRequest = Parameters<Llm['generateJson']>[0];
export type ChatWithToolsRequest = Parameters<Llm['chatWithTools']>[0];
export type ChatWithToolsResult = Awaited<ReturnType<Llm['chatWithTools']>>;

export interface MockLlmOptions {
  /** 기본: 글자 수를 4로 나눠 올림(결정론적). 시험이 임의 토큰 수를 주입할 때 바꾼다. */
  countTokens?: (req: { role: 'live'; text: string }) => number | Promise<number>;
  /**
   * generateJson 대본. 던지면 LLM 실패. 기본은 `role='review'`에 빈 복기 결과(`{items:[],repeated:[],retrieval_results:[]}`, 원가 0)이고
   * 다른 역할은 거부한다.
   */
  generateJson?: (req: GenerateJsonRequest) => { data: unknown; cost_usd: number } | Promise<{ data: unknown; cost_usd: number }>;
  /** chatWithTools 대본(S5b-1). 기본은 도구 호출 없는 짧은 답(원가 0). 던지면 LLM 실패. */
  chatWithTools?: (req: ChatWithToolsRequest) => ChatWithToolsResult | Promise<ChatWithToolsResult>;
}

const defaultGenerateJson: NonNullable<MockLlmOptions['generateJson']> = (req) => {
  if (req.role === 'review') {
    return { data: { items: [], repeated: [], retrieval_results: [] }, cost_usd: 0 };
  }
  throw new Error(`MockLlm.generateJson is not scripted for role ${req.role}`);
};

/** 네트워크를 쓰지 않는 모의 Llm. countTokens 호출은 `countTokensCalls`에 남는다. */
export class MockLlm implements Llm {
  readonly countTokensCalls: Array<{ role: 'live'; text: string }> = [];
  /** generateJson 호출(프롬프트 포함). 시험이 입력을 확인한다. */
  readonly generateJsonCalls: GenerateJsonRequest[] = [];
  private countTokensImpl: NonNullable<MockLlmOptions['countTokens']>;
  private generateJsonImpl: NonNullable<MockLlmOptions['generateJson']>;
  /** chatWithTools 호출(시스템 지시·메시지·도구 목록 포함). 시험이 모델 입력을 확인한다. */
  readonly chatCalls: ChatWithToolsRequest[] = [];
  private chatImpl: NonNullable<MockLlmOptions['chatWithTools']>;

  constructor(options: MockLlmOptions = {}) {
    this.countTokensImpl = options.countTokens ?? ((req) => Math.max(1, Math.ceil(req.text.length / 4)));
    this.generateJsonImpl = options.generateJson ?? defaultGenerateJson;
    this.chatImpl = options.chatWithTools ?? (() => ({ text: '네, 도와드릴게요.', toolCalls: [], cost_usd: 0 }));
  }

  /** 이후 chatWithTools 결과를 바꾼다. */
  setChatWithTools(impl: NonNullable<MockLlmOptions['chatWithTools']>): void {
    this.chatImpl = impl;
  }

  /** 이후 generateJson 결과를 바꾼다. */
  setGenerateJson(impl: NonNullable<MockLlmOptions['generateJson']>): void {
    this.generateJsonImpl = impl;
  }

  /** 이후 countTokens 결과를 바꾼다. */
  setCountTokens(impl: NonNullable<MockLlmOptions['countTokens']>): void {
    this.countTokensImpl = impl;
  }

  async generateJson<T>(req: GenerateJsonRequest): Promise<{ data: T; cost_usd: number }> {
    this.generateJsonCalls.push(req);
    const result = await this.generateJsonImpl(req);
    return { data: result.data as T, cost_usd: result.cost_usd };
  }

  async chatWithTools(req: ChatWithToolsRequest): Promise<ChatWithToolsResult> {
    this.chatCalls.push({ ...req, messages: req.messages.map((m) => ({ ...m })), tools: [...req.tools] });
    return this.chatImpl(req);
  }

  async countTokens(req: { role: 'live'; text: string }): Promise<number> {
    this.countTokensCalls.push({ role: req.role, text: req.text });
    return this.countTokensImpl(req);
  }
}
