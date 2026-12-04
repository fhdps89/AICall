// §3.4 Llm 인터페이스. countTokens(S2-1)·generateJson(S3-2)·chatWithTools(S5b-1).
export type LlmRole = 'review' | 'lecture_script' | 'lecture_quiz' | 'coach';
export type CoachToolName = 'propose_plan_change' | 'propose_progress_adjust' | 'get_progress' | 'get_mistake_stats';

/** 모델에 주는 코치 도구 4개(제안·읽기 전용, 쓰기 도구 없음). 이 배열이 유일한 목록이다(S5b-1 수용 6). */
export const COACH_TOOLS: readonly CoachToolName[] = ['propose_plan_change', 'propose_progress_adjust', 'get_progress', 'get_mistake_stats'];

/** 읽기 도구 결과를 같은 대화에 되돌려 줄 때 쓰는 값(S5b-1 추가, 선택). */
export interface CoachToolResult {
  name: CoachToolName;
  args: unknown;
  result: unknown;
}

export interface Llm {
  generateJson<T>(req: { role: LlmRole; prompt: string; schema: unknown; timeoutMs: number }): Promise<{ data: T; cost_usd: number }>;
  /**
   * 코치 함수 호출 한 번. `system`(시스템 지시)과 `toolResults`(앞 회차 읽기 도구 결과)는 S5b-1이 더한 선택 필드다.
   * 어댑터는 도구를 실행하지 않는다. 모델이 고른 도구 이름·인자만 돌려주고, 실행·검증은 서버 PlanModule이 한다.
   */
  chatWithTools(req: {
    role: 'coach';
    messages: Array<{ role: 'user' | 'coach'; text: string }>;
    tools: CoachToolName[];
    system?: string;
    toolResults?: CoachToolResult[];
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
