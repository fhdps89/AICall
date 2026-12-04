import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CALENDAR_INVARIANT } from '../../../server/domain/coach/progressAdjust.js';
import { canApplyPendingProposal, QUICK_APPROVE_MAX_AGE_MS } from '../../../server/domain/coach/proposalGate.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { COACH_UID, changeIdOf, chat, planOf, propose, setCompletedCalls, signUpCoachUser } from '../../helpers/coachFixtures.js';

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

const SEC = 1000;

describe('acceptance 3: quick approval only within 10 minutes and in the same session', () => {
  it('「응」 at 9m59s applies the card', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    env.clock.advanceBy(9 * 60 * SEC + 59 * SEC);
    const callsBefore = env.llm.chatCalls.length;
    const { status, body } = await chat(client, '응', res.coach_session_id);
    expect(status).toBe(200);
    expect(planOf(env).anchor_lesson_index).toBe(2);
    expect(body.reply).toContain(CALENDAR_INVARIANT);
    // 빠른 답은 LLM을 부르지 않는다.
    expect(env.llm.chatCalls.length).toBe(callsBefore);
  });

  it('「응」 at 10m01s is blocked as expired and Plan stays', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    env.clock.advanceBy(10 * 60 * SEC + 1 * SEC);
    const planBefore = planOf(env);
    const { status, body } = await chat(client, '응', res.coach_session_id);
    expect(status).toBe(200);
    expect(body.reply).toContain('만료');
    expect(planOf(env)).toEqual(planBefore);
  });

  it('the approve button on an expired card is 409 EXPIRED', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    env.clock.advanceBy(10 * 60 * SEC + 1 * SEC);
    const response = await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe('EXPIRED');
  });

  it('boundary is inclusive at exactly 10 minutes and exclusive 1 ms later', () => {
    const change = { change_id: 'c', status: 'proposed', proposed_at_ms: 0, coach_session_id: 's' };
    expect(canApplyPendingProposal(change, { nowMs: QUICK_APPROVE_MAX_AGE_MS, viaQuickReply: true, sessionId: 's' }).ok).toBe(true);
    expect(canApplyPendingProposal(change, { nowMs: QUICK_APPROVE_MAX_AGE_MS + 1, viaQuickReply: true, sessionId: 's' }).ok).toBe(false);
    expect(canApplyPendingProposal(change, { nowMs: 1, viaQuickReply: true, sessionId: 'other' })).toMatchObject({ ok: false, reason: 'not_in_session' });
  });

  it('a stale card (a call happened after the proposal) is blocked for quick approval', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    await setCompletedCalls(env, 1);
    const planBefore = planOf(env);
    const { body } = await chat(client, '응', res.coach_session_id);
    expect(body.reply).toContain('진도가 바뀌었어요');
    expect(planOf(env)).toEqual(planBefore);
  });

  it('「응」 in a different session does not approve the other session card', async () => {
    const { env, client } = await setup();
    await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    env.llm.setChatWithTools(() => ({ text: '무엇을 할까요?', toolCalls: [], cost_usd: 0 }));
    const planBefore = planOf(env);
    const { body } = await chat(client, '응');
    expect(body.card).toBeUndefined();
    expect(planOf(env)).toEqual(planBefore);
  });
});

describe('acceptance 3: revert restores only the changed fields', () => {
  it('set_pace revert restores the pace and anchors; Progress untouched', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'set_pace', days: 2 }, '통화당 2과로 바꿔줘');
    await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    env.store.resetWrites();
    const response = await client.post(`/api/coach/changes/${changeIdOf(res)}/revert`, {});
    expect(response.status).toBe(200);
    expect(planOf(env)).toMatchObject({ anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 });
    expect(env.store.writes.filter((w) => w.path.includes('/progress/'))).toHaveLength(0);
    expect(env.store.writes).toHaveLength(2);
    const planWrite = env.store.writes.find((w) => w.path.includes('/plan/'));
    expect(Object.keys(planWrite?.data ?? {}).sort()).toEqual(['anchor_completed_calls', 'anchor_lesson_index', 'lessons_per_call', 'updated_at']);
    const change = env.store.peek(`accounts/${COACH_UID}/plan_changes/${changeIdOf(res)}`) as Record<string, unknown>;
    expect(change.status).toBe('reverted');
  });

  it('set_pace revert after a call re-anchors at the live position and restores only the pace', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'set_pace', days: 2 }, '통화당 2과로 바꿔줘');
    await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    await setCompletedCalls(env, 1); // 0 + 1×2 = 2
    expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/revert`, {})).status).toBe(200);
    expect(planOf(env)).toMatchObject({ anchor_lesson_index: 2, anchor_completed_calls: 1, lessons_per_call: 1 });
  });

  it('a lesson change cannot be reverted after a call moved the position (409 STALE)', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    await setCompletedCalls(env, 1);
    const response = await client.post(`/api/coach/changes/${changeIdOf(res)}/revert`, {});
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe('STALE');
  });

  it('only the most recent approved change can be reverted', async () => {
    const { env, client } = await setup();
    const first = await propose(env, client, { intent: 'pull_forward', days: 1 }, '1과 당겨줘');
    await client.post(`/api/coach/changes/${changeIdOf(first)}/approve`, {});
    env.clock.advanceBy(1000);
    const second = await propose(env, client, { intent: 'set_lesson', lesson_number: 5 }, '5과로 가줘');
    await client.post(`/api/coach/changes/${changeIdOf(second)}/approve`, {});
    expect((await client.post(`/api/coach/changes/${changeIdOf(first)}/revert`, {})).status).toBe(409);
    expect((await client.post(`/api/coach/changes/${changeIdOf(second)}/revert`, {})).status).toBe(200);
    expect(planOf(env).anchor_lesson_index).toBe(1);
  });

  it('「되돌려」 returns an undo card without writing Plan', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    const planBefore = planOf(env);
    const { body } = await chat(client, '되돌려');
    expect(body.card).toMatchObject({ kind: 'undo', change_id: changeIdOf(res) });
    expect(planOf(env)).toEqual(planBefore);
  });
});

describe('acceptance 3: no Google Calendar calls anywhere', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sources(full);
      return /\.(ts|tsx)$/.test(name) ? [full] : [];
    });
  }

  it('server and client code never reference a calendar API', () => {
    const files = [...sources(path.resolve('server')), ...sources(path.resolve('client/src'))];
    const offenders = files.filter((f) => /calendar\.googleapis|googleapis.*calendar|calendar_v3|calendar\.events/i.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the client has no direct Plan writes (no applyPlanChange/revertPlanChange, no Firestore)', () => {
    const files = sources(path.resolve('client/src'));
    const offenders = files.filter((f) => /applyPlanChange|revertPlanChange|firebase\/firestore|anchor_lesson_index\s*:/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
