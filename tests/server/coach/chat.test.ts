import { afterEach, describe, expect, it } from 'vitest';
import { COACH_TOOLS } from '../../../server/adapters/llm.js';
import { COACH_TOOL_DECLARATIONS } from '../../../server/adapters/llm/gemini.js';
import { kstDate } from '../../../server/lib/kstDate.js';
import { capBucketOf, capLimit } from '../../../server/modules/caps/buckets.js';
import { usageDailyDocPath } from '../../../server/modules/call/paths.js';
import { SWITCH_LIST_REPLY } from '../../../server/modules/plan/coachChat.js';
import type { AccountKind } from '../../../shared/types/common.js';
import { seedCounters } from '../../helpers/capFixtures.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { COACH_UID, chat, planOf, scriptTool, signUpCoachUser, writesUnder } from '../../helpers/coachFixtures.js';

const open: AuthedRequest[] = [];
const envs: TestEnv[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  envs.splice(0).forEach((e) => e.dispose());
});

async function setup(options: Parameters<typeof createTestEnv>[0] = {}): Promise<{ env: TestEnv; client: AuthedRequest }> {
  const env = createTestEnv(options);
  envs.push(env);
  const client = await signUpCoachUser(env);
  open.push(client);
  return { env, client };
}

const kindOf = (env: TestEnv): AccountKind => (env.store.peek(`accounts/${COACH_UID}`) as { kind: AccountKind }).kind;
const usageOf = (env: TestEnv) => env.store.peek(usageDailyDocPath(COACH_UID, kstDate(env.clock.now()))) as Record<string, number> | null;

describe('acceptance 5: coach message cap, cost, no switch_curriculum', () => {
  it('the message over the daily cap is 429 CAP_COACH and the model is not called', async () => {
    const { env, client } = await setup();
    const limit = capLimit(capBucketOf(kindOf(env)), 'coach_msgs');
    expect(limit).toBe(40);
    await seedCounters(env, COACH_UID, kstDate(env.clock.now()), kindOf(env), { coach_msgs: limit - 1 });
    expect((await chat(client, '안녕하세요')).status).toBe(200);
    const before = env.llm.chatCalls.length;
    const { status, body } = await chat(client, '하나 더');
    expect(status).toBe(429);
    expect(body.error).toBe('CAP_COACH');
    expect(env.llm.chatCalls.length).toBe(before);
    expect(usageOf(env)?.coach_msgs).toBe(limit);
  });

  it('coach_cost_usd accumulates across messages', async () => {
    const { env, client } = await setup();
    env.llm.setChatWithTools(() => ({ text: '좋아요.', toolCalls: [], cost_usd: 0.0012 }));
    await chat(client, '안녕하세요');
    await chat(client, '오늘 뭐 해요?');
    expect(usageOf(env)?.coach_msgs).toBe(2);
    expect(usageOf(env)?.coach_cost_usd).toBeCloseTo(0.0024, 10);
  });

  it('no switch_curriculum intent exists; propose_plan_change includes add_topic and a model asking for switch_curriculum gets a settings pointer', async () => {
    const { env, client } = await setup();
    const declared = COACH_TOOL_DECLARATIONS.propose_progress_adjust.parametersJsonSchema as { properties: { intent: { enum: string[] } } };
    expect(declared.properties.intent.enum).not.toContain('switch_curriculum');
    expect(declared.properties.intent.enum).not.toContain('add_topic');
    const planDecl = COACH_TOOL_DECLARATIONS.propose_plan_change.parametersJsonSchema as {
      properties: { intent: { enum: string[] }; title_en?: unknown; goal_en?: unknown; key_phrases_en?: unknown };
    };
    expect(planDecl.properties.intent.enum).not.toContain('switch_curriculum');
    expect(planDecl.properties.intent.enum).toContain('add_topic');
    expect(planDecl.properties.title_en).toBeDefined();
    expect(planDecl.properties.goal_en).toBeDefined();
    expect(planDecl.properties.key_phrases_en).toBeDefined();

    env.store.resetWrites();
    scriptTool(env, 'propose_plan_change', { intent: 'switch_curriculum', curriculum_id: 'opic' });
    const { body } = await chat(client, 'OPIC으로 바꿔줘');
    expect(body.reply).toBe(SWITCH_LIST_REPLY);
    expect(body.card).toBeUndefined();
    expect(writesUnder(env, '/plan_changes/')).toBe(0);
    expect(writesUnder(env, '/plan/')).toBe(0);
    expect((env.store.peek(`accounts/${COACH_UID}`) as { active_curriculum: string }).active_curriculum).toBe('us_travel');
  });

  it('list switching works only through the settings API (API-05)', async () => {
    const { env, client } = await setup();
    const response = await client.post('/api/account/curriculum', { curriculum: 'opic' });
    expect(response.status).toBe(204);
    expect((env.store.peek(`accounts/${COACH_UID}`) as { active_curriculum: string }).active_curriculum).toBe('opic');
  });

  it('add_topic creates a proposal card for a valid draft without touching Plan, and rejects incomplete drafts without a card', async () => {
    const { env, client } = await setup();
    const planBefore = planOf(env);
    scriptTool(env, 'propose_plan_change', { intent: 'add_topic', title_en: 'hotel' });
    const bad = await chat(client, '호텔 주제 넣어줘');
    expect(bad.body.card).toBeUndefined();
    expect(planOf(env)).toEqual(planBefore);

    scriptTool(env, 'propose_plan_change', {
      intent: 'add_topic',
      title_en: 'Hotel check-in problem',
      goal_en: 'Explain a room issue politely at the front desk',
      key_phrases_en: ['There seems to be a problem with my room.'],
    });
    const good = await chat(client, '호텔 문제 주제 넣어줘');
    expect(good.body.card?.kind).toBe('proposal');
    expect(planOf(env)).toEqual(planBefore);
  });

  it('without coach deps the chat is 503 MAINTENANCE before the cap: the message is not counted', async () => {
    const { env, client } = await setup({ noCoach: true });
    const { status, body } = await chat(client, '안녕하세요');
    expect(status).toBe(503);
    expect(body.error).toBe('MAINTENANCE');
    expect(usageOf(env)?.coach_msgs ?? 0).toBe(0);
  });

  it('LLM failure is 503, writes no messages and still counts the message', async () => {
    const { env, client } = await setup();
    env.llm.setChatWithTools(() => {
      throw new Error('boom');
    });
    env.store.resetWrites();
    const { status } = await chat(client, '안녕하세요');
    expect(status).toBe(503);
    expect(writesUnder(env, '/coach_messages/')).toBe(0);
    // 상한은 LLM 앞에서 센다(S5-3 설계): 모델이 실패해도 1건으로 남는다.
    expect(usageOf(env)?.coach_msgs).toBe(1);
  });

  it('rejects bad bodies with 400', async () => {
    const { client } = await setup();
    expect((await client.post('/api/coach/chat', { text: '' })).status).toBe(400);
    expect((await client.post('/api/coach/chat', { text: 'x'.repeat(1001) })).status).toBe(400);
    expect((await client.post('/api/coach/chat', { text: 'hi', coach_session_id: 'nope' })).status).toBe(400);
    expect((await client.post('/api/coach/chat', { text: 'hi', extra: 1 })).status).toBe(400);
  });

  it('writes both messages of a turn in the same session and reuses the session id', async () => {
    const { env, client } = await setup();
    const first = await chat(client, '안녕하세요');
    const second = await chat(client, '또 왔어요', first.body.coach_session_id);
    expect(second.body.coach_session_id).toBe(first.body.coach_session_id);
    expect(env.store.count(`accounts/${COACH_UID}/coach_messages`)).toBe(4);
    // 두 번째 호출은 같은 대화 이전 메시지를 함께 넘긴다.
    expect(env.llm.chatCalls.at(-1)?.messages.map((m) => m.role)).toEqual(['user', 'coach', 'user']);
  });
});

describe('acceptance 6: exactly four tools reach the model', () => {
  it('chatWithTools receives exactly the four proposal/read tools and no write tool', async () => {
    const { env, client } = await setup();
    await chat(client, '안녕하세요');
    const tools = env.llm.chatCalls[0]?.tools ?? [];
    expect([...tools].sort()).toEqual(['get_mistake_stats', 'get_progress', 'propose_plan_change', 'propose_progress_adjust']);
    expect(tools).toHaveLength(4);
    expect([...COACH_TOOLS].sort()).toEqual([...tools].sort());
    expect(Object.keys(COACH_TOOL_DECLARATIONS).sort()).toEqual([...tools].sort());
  });

  it('read tools run on the server; get_mistake_stats carries the level only in the tool result', async () => {
    const { env, client } = await setup();
    let round = 0;
    env.llm.setChatWithTools(() => {
      round += 1;
      return round === 1
        ? { text: '', toolCalls: [{ name: 'get_progress', args: {} }, { name: 'get_mistake_stats', args: {} }], cost_usd: 0.001 }
        : { text: '지금 1과예요. 차근차근 가요.', toolCalls: [], cost_usd: 0.001 };
    });
    env.store.resetWrites();
    const { body } = await chat(client, '내 진도 어때?');
    expect(body.reply).toBe('지금 1과예요. 차근차근 가요.');
    const second = env.llm.chatCalls.at(-1);
    const stats = second?.toolResults?.find((r) => r.name === 'get_mistake_stats')?.result as Record<string, unknown>;
    expect(stats).toMatchObject({ level: 'B1_low', level_sample_small: true, total: 0 });
    const progress = second?.toolResults?.find((r) => r.name === 'get_progress')?.result as Record<string, unknown>;
    expect(progress).toMatchObject({ next_lesson_number: 1, lessons_per_call: 1, curriculum_done: false });
    // 레벨은 어디에도 저장하지 않는다.
    expect(env.store.writes.some((w) => JSON.stringify(w.data ?? {}).includes('B1_low'))).toBe(false);
    expect(usageOf(env)?.coach_cost_usd).toBeCloseTo(0.002, 10);
  });
});
