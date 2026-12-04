import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCurriculum } from '../../../server/domain/curricula.js';
import { coachGreeting } from '../../../server/modules/plan/state.js';
import type { CoachState } from '../../../shared/types/api.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { COACH_UID, changeIdOf, chat, propose, setCompletedCalls, signUpCoachUser } from '../../helpers/coachFixtures.js';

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

async function stateOf(client: AuthedRequest): Promise<CoachState> {
  const response = await client.get('/api/coach/state');
  expect(response.status).toBe(200);
  return (await response.json()) as CoachState;
}

describe('acceptance 8: API-36 returns open cards, memories and banner with zero writes', () => {
  it('fresh account: no cards, no memories, banner none, zero writes', async () => {
    const { env, client } = await setup();
    env.store.resetWrites();
    const state = await stateOf(client);
    expect(env.store.writes).toHaveLength(0);
    expect(state).toMatchObject({ open_cards: [], memories: [], banner: { kind: 'none' } });
  });

  it('an open proposal shows as pending_card and disappears after 10 minutes', async () => {
    const { env, client } = await setup();
    const res = await propose(env, client, { intent: 'pull_forward', days: 2 }, '2과 당겨줘');
    env.llm.setChatWithTools(() => ({ text: '기억할게요.', toolCalls: [], cost_usd: 0 }));
    await chat(client, '여행 표현이 좋아 기억해 줘', res.coach_session_id);
    env.store.resetWrites();
    const state = await stateOf(client);
    expect(env.store.writes).toHaveLength(0);
    expect(state.open_cards.map((c) => c.change_id)).toEqual([changeIdOf(res)]);
    expect(state.banner.kind).toBe('pending_card');
    expect(state.memories).toHaveLength(1);

    env.clock.advanceBy(10 * 60 * 1000 + 1000);
    const later = await stateOf(client);
    expect(later.open_cards).toEqual([]);
    expect(later.banner.kind).toBe('none');
  });

  it('a finished list shows banner list_completed (takes priority over a pending card)', async () => {
    const { env, client } = await setup();
    await propose(env, client, { intent: 'pull_forward', days: 1 }, '1과 당겨줘');
    await setCompletedCalls(env, loadCurriculum('us_travel').length);
    env.store.resetWrites();
    const state = await stateOf(client);
    expect(env.store.writes).toHaveLength(0);
    expect(state.banner.kind).toBe('list_completed');
    expect(state.banner.text_ko).toContain('설정');
  });

  it('greeting: absent 2 days, Sunday review, otherwise none', async () => {
    const { env } = await setup();
    const now = new Date('2026-12-03T03:00:00.000Z'); // 목요일 KST
    expect(coachGreeting({ last_normal_call_at: null }, now).kind).toBe('none');
    expect(coachGreeting({ last_normal_call_at: Timestamp.fromDate(new Date('2026-12-01T03:00:00.000Z')) }, now).kind).toBe('absent_2d');
    expect(coachGreeting({ last_normal_call_at: Timestamp.fromDate(new Date('2026-12-02T03:00:00.000Z')) }, now).kind).toBe('none');
    const sunday = new Date('2026-12-06T03:00:00.000Z');
    expect(coachGreeting({ last_normal_call_at: Timestamp.fromDate(new Date('2026-12-05T03:00:00.000Z')) }, sunday).kind).toBe('sunday_review');
    expect(env.store.peek(`accounts/${COACH_UID}`)).not.toBeNull();
  });
});
