import { afterEach, describe, expect, it } from 'vitest';
import { extractMemoryRequest } from '../../../server/modules/plan/memory.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { COACH_UID, chat, signUpCoachUser } from '../../helpers/coachFixtures.js';
import type { CoachState } from '../../../shared/types/api.js';

const open: AuthedRequest[] = [];
const envs: TestEnv[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  envs.splice(0).forEach((e) => e.dispose());
});

async function setup(): Promise<{ env: TestEnv; client: AuthedRequest }> {
  const env = createTestEnv();
  envs.push(env);
  const client = await signUpCoachUser(env);
  open.push(client);
  return { env, client };
}

const lastSystem = (env: TestEnv): string => env.llm.chatCalls.at(-1)?.system ?? '';

describe('acceptance 4: a deleted memory is gone from the next chat prompt', () => {
  it('memory saved on request, included in the next prompt, excluded after DELETE', async () => {
    const { env, client } = await setup();
    await chat(client, '저는 과거형이 약해요 기억해 줘');
    const state = (await (await client.get('/api/coach/state')).json()) as CoachState;
    expect(state.memories).toHaveLength(1);
    expect(state.memories[0]).toMatchObject({ kind: 'weakness', content: '저는 과거형이 약해요' });

    await chat(client, '오늘 뭐 하면 좋을까?');
    expect(lastSystem(env)).toContain('저는 과거형이 약해요');

    const id = state.memories[0]?.memory_id as string;
    env.store.resetWrites();
    const del = await client.delete(`/api/coach/memory/${id}`);
    expect(del.status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]).toMatchObject({ op: 'delete' });

    await chat(client, '오늘 뭐 하면 좋을까?');
    expect(lastSystem(env)).not.toContain('저는 과거형이 약해요');
    expect(lastSystem(env)).toContain('[기억]\n(없음)');
  });

  it('deleting twice or deleting a missing id is 404', async () => {
    const { client } = await setup();
    await chat(client, '저녁 통화가 좋아 기억해 줘');
    const state = (await (await client.get('/api/coach/state')).json()) as CoachState;
    const id = state.memories[0]?.memory_id as string;
    expect((await client.delete(`/api/coach/memory/${id}`)).status).toBe(204);
    expect((await client.delete(`/api/coach/memory/${id}`)).status).toBe(404);
    expect((await client.delete('/api/coach/memory/not-a-ulid')).status).toBe(404);
  });

  it("another user's memory cannot be deleted (404) and stays", async () => {
    const { env, client } = await setup();
    await chat(client, '저녁 통화가 좋아 기억해 줘');
    const state = (await (await client.get('/api/coach/state')).json()) as CoachState;
    const id = state.memories[0]?.memory_id as string;
    const other = await signUpCoachUser(env, 'us_travel', 'coach-u2');
    open.push(other);
    expect((await other.delete(`/api/coach/memory/${id}`)).status).toBe(404);
    expect(env.store.peek(`accounts/${COACH_UID}/coach_memories/${id}`)).not.toBeNull();
  });

  it('DELETE without the CSRF header is rejected', async () => {
    const { env } = await setup();
    const noCsrf = await env.authedRequest(COACH_UID, { email: `${COACH_UID}@example.test`, csrf: 'missing' });
    open.push(noCsrf);
    const response = await noCsrf.delete('/api/coach/memory/01JZZZZZZZZZZZZZZZZZZZZZZZ');
    expect(response.status).toBe(403);
  });

  it('extractMemoryRequest only fires on an explicit 「기억해」 request', () => {
    expect(extractMemoryRequest('주말엔 쉬고 싶어 기억해 줘')).toEqual({ kind: 'constraint', content: '주말엔 쉬고 싶어' });
    expect(extractMemoryRequest('발음이 어려워 기억해')).toEqual({ kind: 'weakness', content: '발음이 어려워' });
    expect(extractMemoryRequest('여행 표현이 좋아요 기억해 주세요')).toEqual({ kind: 'preference', content: '여행 표현이 좋아요' });
    expect(extractMemoryRequest('오늘 2과 당겨줘')).toBeNull();
    expect(extractMemoryRequest('기억해 줘')).toBeNull();
  });
});
