// §3.4 Llm 인터페이스. S2-1에서는 countTokens만 실제 구현이 있고, 나머지는 선언만 한다(이후 단계에서 채움).
export type LlmRole = 'review' | 'lecture_script' | 'lecture_quiz' | 'coach';
export type CoachToolName = 'propose_plan_change' | 'propose_progress_adjust' | 'get_progress' | 'get_mistake_stats';

export interface Llm {
  generateJson<T>(req: { role: LlmRole; prompt: string; schema: unknown; timeoutMs: number }): Promise<{ data: T; cost_usd: number }>;
  chatWithTools(req: {
    role: 'coach';
    messages: Array<{ role: 'user' | 'coach'; text: string }>;
    tools: CoachToolName[];
  }): Promise<{ text: string; toolCalls: Array<{ name: CoachToolName; args: unknown }>; cost_usd: number }>;
  /** 지시서 토큰 수. 수신 판정(0.9배)의 기준이라 서버가 모델 쪽 토큰 계산을 거친다(오프라인 추정 금지). */
  countTokens(req: { role: 'live'; text: string }): Promise<number>;
}

/**
 * LLM 일시 실패 분류(S4-1 강의 대본·퀴즈). `AbortError`·`TimeoutError`는 `STEP_TIMEOUT`, HTTP 429는 `RATE_LIMITED`, 나머지는 null.
 * 어댑터가 감싼 오류는 `cause`를 따라가 원래 오류를 본다.
 */
export function classifyLlmTransient(error: unknown): 'STEP_TIMEOUT' | 'RATE_LIMITED' | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    const value = current as { name?: unknown; status?: unknown; code?: unknown; cause?: unknown };
    if (value.name === 'AbortError' || value.name === 'TimeoutError') return 'STEP_TIMEOUT';
    if (value.status === 429 || value.code === 429) return 'RATE_LIMITED';
    current = value.cause;
  }
  return null;
}
