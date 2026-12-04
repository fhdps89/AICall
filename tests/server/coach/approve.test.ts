import { afterEach, describe, expect, it } from 'vitest';
import { loadCurriculum } from '../../../server/domain/curricula.js';
import type { Db, DbTransaction } from '../../../server/lib/firestore.js';
import { approvePlanChange } from '../../../server/modules/plan/approve.js';
import { CoachError } from '../../../server/modules/plan/errors.js';
import { progressDocPath } from '../../../server/modules/review/progressDefaults.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import {
  COACH_UID,
  changeIdOf,
  chat,
  planOf,
  progressOf,
  propose,
  scriptTool,
  setCompletedCalls,
  signUpCoachUser,
  writesUnder,
} from '../../helpers/coachFixtures.js';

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

const anchors = (plan: Record<string, unknown>) => ({
  anchor_lesson_index: plan.anchor_lesson_index,
  anchor_completed_calls: plan.anchor_completed_calls,
  lessons_per_call: plan.lessons_per_call,
});

describe('acceptance 1: proposal alone never changes Plan; one-tap approval writes the new anchor', () => {
  it('pull_forward proposal keeps Plan, approval records before/after and writes 0 to Progress', async () => {
    const { env, client } = await setup();
    const planBefore = planOf(env);
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    expect(res.card?.kind).toBe('proposal');
    expect(planOf(env)).toEqual(planBefore);

    env.store.resetWrites();
    const progressBefore = progressOf(env);
    const response = await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      plan: { curriculum_id: 'us_travel', next_lesson_index: 2, lessons_per_call: 1, curriculum_done: false },
    });
    expect(writesUnder(env, '/progress/')).toBe(0);
    expect(progressOf(env)).toEqual(progressBefore);
    expect(writesUnder(env, '/plan/')).toBe(1);
    expect(writesUnder(env, '/plan_changes/')).toBe(1);
    expect(env.store.writes).toHaveLength(2);
    expect(anchors(planOf(env))).toEqual({ anchor_lesson_index: 2, anchor_completed_calls: 0, lessons_per_call: 1 });
    const change = env.store.peek(`accounts/${COACH_UID}/plan_changes/${changeIdOf(res)}`) as Record<string, unknown>;
    expect(change.status).toBe('approved');
    expect(change.before).toEqual({ anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 });
    expect(change.after).toEqual({ anchor_lesson_index: 2, anchor_completed_calls: 0, lessons_per_call: 1 });
  });

  it('set_lesson approval moves to the requested lesson (1-based in, 0-based stored)', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'set_lesson', lesson_number: 5 }, '5과로 가줘');
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {})).status).toBe(200);
    expect(planOf(env).anchor_lesson_index).toBe(4);
  });

  it('postpone is an info card only: no PlanChange and no Plan write', async () => {
    const { env, client } = await setup();
    env.store.resetWrites();
    scriptTool(env, 'propose_progress_adjust', { intent: 'postpone' });
    const { status, body } = await chat(client, '오늘은 미뤄줘');
    expect(status).toBe(200);
    expect(body.card?.kind).toBe('info');
    expect(writesUnder(env, '/plan_changes/')).toBe(0);
    expect(writesUnder(env, '/plan/')).toBe(0);
  });
});

describe('acceptance 2: set_pace re-anchors at the computed position (no retroactive pace)', () => {
  it('after 3 calls at pace 1, set_pace 2 anchors at lesson index 3 and only later calls move by 2', async () => {
    const { env, client } = await setup();
    await setCompletedCalls(env, 3);
    const res = await propose(env, client, { intent: 'set_pace', days: 2 }, '통화당 2과로 바꿔줘');
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {})).status).toBe(200);
    expect(anchors(planOf(env))).toEqual({ anchor_lesson_index: 3, anchor_completed_calls: 3, lessons_per_call: 2 });

    // 그 뒤 정상 통화 1회: 3 + 1×2 = 5 (소급했다면 0 + 4×2 = 8).
    await setCompletedCalls(env, 4);
    const home = (await (await client.get('/api/home')).json()) as { next_lesson_index: number };
    expect(home.next_lesson_index).toBe(5);
  });

  it('calls completed between proposal and approval are anchored at approval time', async () => {
    const { env, client } = await setup();
    await setCompletedCalls(env, 3);
    const res = await propose(env, client, { intent: 'set_pace', days: 3 }, '매 통화 3과씩으로 해줘');
    await setCompletedCalls(env, 4);
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {})).status).toBe(200);
    expect(anchors(planOf(env))).toEqual({ anchor_lesson_index: 4, anchor_completed_calls: 4, lessons_per_call: 3 });
    const change = env.store.peek(`accounts/${COACH_UID}/plan_changes/${changeIdOf(res)}`) as Record<string, unknown>;
    expect(change.before).toEqual({ anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 });
  });
});

describe('edge cases', () => {
  it('pull_forward on the last lesson creates no card', async () => {
    const { env, client } = await setup();
    const last = loadCurriculum('us_travel').length - 1;
    await env.store.update(`accounts/${COACH_UID}/plan/us_travel`, { anchor_lesson_index: last });
    env.store.resetWrites();
    scriptTool(env, 'propose_progress_adjust', { intent: 'pull_forward', days: 3 });
    const { body } = await chat(client, '3과 당겨줘');
    expect(body.card).toBeUndefined();
    expect(body.reply).toContain('마지막 과');
    expect(writesUnder(env, '/plan_changes/')).toBe(0);
  });

  it('set_lesson with a lesson number that does not exist creates no card', async () => {
    const { env, client } = await setup();
    const count = loadCurriculum('us_travel').length;
    env.store.resetWrites();
    scriptTool(env, 'propose_progress_adjust', { intent: 'set_lesson', lesson_number: count + 1 });
    const { body } = await chat(client, `${count + 1}과로 가줘`);
    expect(body.card).toBeUndefined();
    expect(body.reply).toContain(`1~${count}과`);
    expect(writesUnder(env, '/plan_changes/')).toBe(0);
  });

  it('approving the same card twice: second is 409 INVALID_TRANSITION and Plan is unchanged', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 1 }, '1과 당겨줘');
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {})).status).toBe(200);
    const planAfter = planOf(env);
    const second = await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe('INVALID_TRANSITION');
    expect(planOf(env)).toEqual(planAfter);
  });

  it('two simultaneous approvals of the same card: exactly one wins', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    const id = changeIdOf(res);
    const [a, b] = await Promise.all([client.post(`/api/coach/changes/${id}/approve`, {}), client.post(`/api/coach/changes/${id}/approve`, {})]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(planOf(env).anchor_lesson_index).toBe(2);
  });

  it('a normal-call review completing before approval makes the card stale (409 STALE, Plan unchanged)', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    await setCompletedCalls(env, 1);
    const planBefore = planOf(env);
    const response = await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe('STALE');
    expect(planOf(env)).toEqual(planBefore);
  });

  it('a review committing inside the approval transaction forces a retry that re-checks staleness', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    let injected = false;
    let attempts = 0;
    const racing: Db = Object.create(env.store) as Db;
    racing.runTransaction = <T>(fn: (tx: DbTransaction) => Promise<T>) =>
      env.store.runTransaction(async (tx) => {
        attempts += 1;
        const wrapped: DbTransaction = {
          get: async (path) => {
            const value = await tx.get(path);
            if (!injected && path === progressDocPath(COACH_UID, 'us_travel')) {
              injected = true;
              await env.store.update(path, { completed_calls: 1 });
            }
            return value;
          },
          countWhere: (p, f, v) => tx.countWhere(p, f, v),
          create: (p, d) => tx.create(p, d),
          set: (p, d) => tx.set(p, d),
          update: (p, d) => tx.update(p, d),
        };
        return fn(wrapped);
      });
    const planBefore = planOf(env);
    await expect(approvePlanChange({ db: racing, clock: env.clock }, COACH_UID, changeIdOf(res), { viaQuickReply: false })).rejects.toSatisfy(
      (e: unknown) => e instanceof CoachError && e.code === 'STALE',
    );
    expect(attempts).toBe(2);
    expect(planOf(env)).toEqual(planBefore);
  });

  it('unknown change id is 404', async () => {
    const { client } = await setup();
    const response = await client.post('/api/coach/changes/01JZZZZZZZZZZZZZZZZZZZZZZZ/approve', {});
    expect(response.status).toBe(404);
  });
});
