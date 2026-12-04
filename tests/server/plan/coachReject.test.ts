import { afterEach, describe, expect, it } from 'vitest';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { COACH_UID, changeIdOf, chat, planOf, propose, signUpCoachUser } from '../../helpers/coachFixtures.js';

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

describe('acceptance 7: API-33 reject writes only PlanChange rejected', () => {
  it('reject keeps Plan, writes exactly one PlanChange update, second reject is 409', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    const planBefore = planOf(env);
    env.store.resetWrites();
    const first = await client.post(`/api/coach/changes/${changeIdOf(res)}/reject`, {});
    expect(first.status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    expect(env.store.writes[0]?.path).toBe(`accounts/${COACH_UID}/plan_changes/${changeIdOf(res)}`);
    expect(Object.keys(env.store.writes[0]?.data ?? {}).sort()).toEqual(['decided_at', 'status']);
    expect(planOf(env)).toEqual(planBefore);
    const change = env.store.peek(`accounts/${COACH_UID}/plan_changes/${changeIdOf(res)}`) as Record<string, unknown>;
    expect(change.status).toBe('rejected');

    const second = await client.post(`/api/coach/changes/${changeIdOf(res)}/reject`, {});
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe('INVALID_TRANSITION');
    expect(planOf(env)).toEqual(planBefore);
  });

  it('a rejected card cannot be approved afterwards (409)', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'set_pace', days: 2 }, '통화당 2과로 바꿔줘');
    await client.post(`/api/coach/changes/${changeIdOf(res)}/reject`, {});
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {})).status).toBe(409);
    expect(planOf(env).lessons_per_call).toBe(1);
  });

  it('rejecting an approved card is 409', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 1 }, '1과 당겨줘');
    await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/reject`, {})).status).toBe(409);
  });

  it('「아니」 quick reply rejects the single in-session card without calling the model', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    const calls = env.llm.chatCalls.length;
    const { body } = await chat(client, '아니', res.coach_session_id);
    expect(body.reply).toContain('진도는 그대로');
    expect(env.llm.chatCalls.length).toBe(calls);
    const change = env.store.peek(`accounts/${COACH_UID}/plan_changes/${changeIdOf(res)}`) as Record<string, unknown>;
    expect(change.status).toBe('rejected');
  });

  it("another user's card is 404", async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    const other = await signUpCoachUser(env, 'us_travel', 'coach-u2');
    open.push(other);
    expect((await other.post(`/api/coach/changes/${changeIdOf(res)}/reject`, {})).status).toBe(404);
  });
});
