import type { CoachToolName } from '../../server/adapters/llm.js';
import { planDocPath } from '../../server/modules/plan/defaults.js';
import { progressDocPath } from '../../server/modules/review/progressDefaults.js';
import type { CoachChatResponse } from '../../shared/types/api.js';
import type { CurriculumId } from '../../shared/types/common.js';
import type { AuthedRequest, TestEnv } from './createTestEnv.js';
import { signUpReal } from './flows.js';

export const COACH_UID = 'coach-u1';

/** 실제 가입(API-02)으로 두 목록 Plan·Progress까지 만든 클라이언트. */
export async function signUpCoachUser(env: TestEnv, curriculum: CurriculumId = 'us_travel', uid = COACH_UID): Promise<AuthedRequest> {
  return signUpReal(env, uid, `${uid}@example.test`, curriculum);
}

export function planOf(env: TestEnv, uid = COACH_UID, curriculum: CurriculumId = 'us_travel'): Record<string, unknown> {
  return env.store.peek(planDocPath(uid, curriculum)) as Record<string, unknown>;
}

export function progressOf(env: TestEnv, uid = COACH_UID, curriculum: CurriculumId = 'us_travel'): Record<string, unknown> {
  return env.store.peek(progressDocPath(uid, curriculum)) as Record<string, unknown>;
}

/** 정상 통화 복기(ReviewModule)가 `completed_calls`를 올린 상황을 흉내 낸다(시험 시딩 전용, 앱 밖 직접 쓰기). */
export async function setCompletedCalls(env: TestEnv, n: number, uid = COACH_UID, curriculum: CurriculumId = 'us_travel'): Promise<void> {
  await env.store.update(progressDocPath(uid, curriculum), { completed_calls: n });
}

/** 모델이 제안 도구 하나를 부르는 대본. */
export function scriptTool(env: TestEnv, name: CoachToolName, args: Record<string, unknown>, costUsd = 0.001): void {
  env.llm.setChatWithTools(() => ({ text: '', toolCalls: [{ name, args }], cost_usd: costUsd }));
}

export async function chat(client: AuthedRequest, text: string, sessionId?: string): Promise<{ status: number; body: CoachChatResponse & Record<string, unknown> }> {
  const response = await client.post('/api/coach/chat', { text, ...(sessionId !== undefined ? { coach_session_id: sessionId } : {}) });
  return { status: response.status, body: (await response.json()) as CoachChatResponse & Record<string, unknown> };
}

/** 제안 카드 하나를 만든다(모델이 propose_progress_adjust를 부른 경우). */
export async function propose(
  env: TestEnv,
  client: AuthedRequest,
  args: Record<string, unknown>,
  text = '진도 조정해 줘',
  sessionId?: string,
): Promise<CoachChatResponse> {
  scriptTool(env, 'propose_progress_adjust', args);
  const { status, body } = await chat(client, text, sessionId);
  if (status !== 200 || body.card?.kind !== 'proposal') throw new Error(`proposal failed: ${status} ${JSON.stringify(body)}`);
  return body;
}

export function changeIdOf(res: CoachChatResponse): string {
  if (res.card?.kind !== 'proposal') throw new Error('no proposal card');
  return res.card.change.change_id;
}

/** 경로 접두사별 쓰기 수(InMemoryDb 쓰기 기록). */
export function writesUnder(env: TestEnv, fragment: string): number {
  return env.store.writes.filter((w) => w.path.includes(fragment)).length;
}
