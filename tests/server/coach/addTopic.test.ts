import { afterEach, describe, expect, it } from 'vitest';
import { CONSENT_VERSION } from '../../../server/config/consent.js';
import { loadCurriculum } from '../../../server/domain/curricula.js';
import type { Db, DbTransaction } from '../../../server/lib/firestore.js';
import { approvePlanChange } from '../../../server/modules/plan/approve.js';
import { CUSTOM_TOPICS_MAX } from '../../../server/modules/plan/coachChat.js';
import { progressDocPath } from '../../../server/modules/review/progressDefaults.js';
import type { CoachChatResponse, CoachState, HomeResponse } from '../../../shared/types/api.js';
import type { CustomTopic } from '../../../shared/types/entities.js';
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

const RESTAURANT_DRAFT = {
  intent: 'add_topic',
  title_en: 'Restaurant reservations',
  goal_en: 'Book a table and confirm time and seating preferences',
  key_phrases_en: ['I would like to book a table for two.', 'Do you have anything near the window?'],
};

async function proposeTopic(
  env: TestEnv,
  client: AuthedRequest,
  draft: Record<string, unknown> = RESTAURANT_DRAFT,
  userText = '레스토랑 예약 토픽 추가해줘',
): Promise<CoachChatResponse> {
  scriptTool(env, 'propose_plan_change', { intent: 'add_topic', ...draft });
  const { status, body } = await chat(client, userText);
  if (status !== 200 || body.card?.kind !== 'proposal') {
    throw new Error(`add_topic proposal failed: ${status} ${JSON.stringify(body)}`);
  }
  return body;
}

describe('acceptance 1: add_topic card -> 1-tap approval -> next lesson in home & call instruction, Progress writes 0', () => {
  it('proposes add_topic without changing Plan; approval places it next in home and call instructions with 0 Progress writes', async () => {
    const { env, client } = await setup();
    await setCompletedCalls(env, 2); // curIdx = 2 (3과 앞)
    const planBefore = planOf(env);

    const res = await proposeTopic(env, client);
    expect(res.card?.kind).toBe('proposal');
    if (res.card?.kind !== 'proposal') throw new Error('expected proposal');
    expect(res.card.change.intent).toBe('add_topic');
    expect(res.card.change.topic).toEqual({
      title_en: RESTAURANT_DRAFT.title_en,
      goal_en: RESTAURANT_DRAFT.goal_en,
      key_phrases_en: RESTAURANT_DRAFT.key_phrases_en,
    });
    // 내부 uid·topic_id·change_id 등은 미리보기에 싣지 않는다.
    expect(Object.keys(res.card.change.topic ?? {}).sort()).toEqual(['goal_en', 'key_phrases_en', 'title_en']);
    expect(planOf(env)).toEqual(planBefore);

    // 승인 전 홈은 여전히 정적 3과
    const homeBefore = (await (await client.get('/api/home')).json()) as HomeResponse;
    expect(homeBefore.next_lesson_index).toBe(2);
    expect(homeBefore.lesson_title_en).toBe(loadCurriculum('us_travel')[2]?.title_en);

    // 승인
    env.store.resetWrites();
    const progressBefore = progressOf(env);
    const approveRes = await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {});
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toEqual({
      plan: { curriculum_id: 'us_travel', next_lesson_index: 2, lessons_per_call: 1, curriculum_done: false },
    });
    expect(writesUnder(env, '/progress/')).toBe(0);
    expect(progressOf(env)).toEqual(progressBefore);
    expect(writesUnder(env, '/plan/')).toBe(1);
    expect(writesUnder(env, '/plan_changes/')).toBe(1);
    expect(env.store.writes).toHaveLength(2);

    const customTopics = planOf(env).custom_topics as CustomTopic[];
    expect(customTopics).toHaveLength(1);
    expect(customTopics[0]).toMatchObject({
      title_en: RESTAURANT_DRAFT.title_en,
      goal_en: RESTAURANT_DRAFT.goal_en,
      key_phrases_en: RESTAURANT_DRAFT.key_phrases_en,
      insert_after_index: 1, // curIdx - 1
      change_id: changeIdOf(res),
    });

    // 홈 API: 다음 과가 추가된 토픽
    const homeAfter = (await (await client.get('/api/home')).json()) as HomeResponse;
    expect(homeAfter.next_lesson_index).toBe(2);
    expect(homeAfter.lesson_title_en).toBe(RESTAURANT_DRAFT.title_en);
    expect(homeAfter.curriculum_done).toBe(false);

    // 통화 준비·시작 지시서: 정적 과와 같은 형식으로 추가 토픽 제목·목표·핵심 표현 포함
    expect((await client.post('/api/account/consent', { consent_version: CONSENT_VERSION })).status).toBe(204);
    expect((await client.post('/api/calls/prepare', {})).status).toBe(200);
    const preparedText = env.llm.countTokensCalls.at(-1)?.text ?? '';
    expect(preparedText).toContain(`Lesson 3 of 14: ${RESTAURANT_DRAFT.title_en}`);
    expect(preparedText).toContain(`Lesson goal: ${RESTAURANT_DRAFT.goal_en}`);
    expect(preparedText).toContain(`- ${RESTAURANT_DRAFT.key_phrases_en[0]}`);
    expect(preparedText).toContain(`- ${RESTAURANT_DRAFT.key_phrases_en[1]}`);

    expect((await client.post('/api/calls', {})).status).toBe(201);
  });

  it('quick reply 「응」 approves an add_topic card in the same session', async () => {
    const { env, client } = await setup();
    const res = await proposeTopic(env, client);
    const { status, body } = await chat(client, '응', res.coach_session_id);
    expect(status).toBe(200);
    expect(body.reply).toContain(RESTAURANT_DRAFT.title_en);
    expect((planOf(env).custom_topics as CustomTopic[])).toHaveLength(1);
    expect((planOf(env).custom_topics as CustomTopic[])[0]?.insert_after_index).toBe(-1);
  });
});

describe('acceptance 2: max 3 custom topics per active list', () => {
  it('blocks a 4th add_topic in the active list without creating a card, while another list with 0 topics still allows it', async () => {
    const { env, client } = await setup();
    for (let i = 1; i <= CUSTOM_TOPICS_MAX; i += 1) {
      const res = await proposeTopic(env, client, {
        title_en: `Topic ${i}`,
        goal_en: `Goal ${i}`,
        key_phrases_en: [`Phrase ${i}`],
      });
      expect((await client.post(`/api/coach/changes/${changeIdOf(res)}/approve`, {})).status).toBe(200);
    }
    expect((planOf(env).custom_topics as CustomTopic[])).toHaveLength(3);

    env.store.resetWrites();
    scriptTool(env, 'propose_plan_change', {
      intent: 'add_topic',
      title_en: 'Topic 4',
      goal_en: 'Goal 4',
      key_phrases_en: ['Phrase 4'],
    });
    const fourth = await chat(client, '네 번째 토픽 추가해줘');
    expect(fourth.status).toBe(200);
    expect(fourth.body.card).toBeUndefined();
    expect(fourth.body.reply).toContain('3개');
    expect(writesUnder(env, '/plan_changes/')).toBe(0);
    expect(writesUnder(env, '/plan/')).toBe(0);

    // 다른 목록(opic)으로 전환하면 토픽 수가 0개라 추가 가능
    expect((await client.post('/api/account/curriculum', { curriculum: 'opic' })).status).toBe(204);
    const opicRes = await proposeTopic(env, client, {
      title_en: 'OPIC Hobby',
      goal_en: 'Describe your weekend hobby',
      key_phrases_en: ['In my free time, I usually go hiking.'],
    });
    expect((await client.post(`/api/coach/changes/${changeIdOf(opicRes)}/approve`, {})).status).toBe(200);
    expect((planOf(env, COACH_UID, 'opic').custom_topics as CustomTopic[])).toHaveLength(1);
    expect((planOf(env, COACH_UID, 'us_travel').custom_topics as CustomTopic[])).toHaveLength(3);
  });

  it('rejects approving a pre-proposed 4th add_topic card with 409 once 3 topics exist', async () => {
    const { env, client } = await setup();
    const pendingFourth = await proposeTopic(env, client, {
      title_en: 'Pre-proposed',
      goal_en: 'Goal',
      key_phrases_en: ['Phrase'],
    });
    for (let i = 1; i <= 3; i += 1) {
      const r = await proposeTopic(env, client, { title_en: `T${i}`, goal_en: `G${i}`, key_phrases_en: [`P${i}`] });
      expect((await client.post(`/api/coach/changes/${changeIdOf(r)}/approve`, {})).status).toBe(200);
    }
    const approveFourth = await client.post(`/api/coach/changes/${changeIdOf(pendingFourth)}/approve`, {});
    expect(approveFourth.status).toBe(409);
  });
});

describe('acceptance 3: invalid topic drafts create no card', () => {
  it('missing title_en, missing goal_en, 0 key_phrases_en, 6 key_phrases_en, or Hangul create no card', async () => {
    const { env, client } = await setup();
    const badPayloads: Array<Record<string, unknown>> = [
      { intent: 'add_topic', goal_en: 'Order food', key_phrases_en: ['Menu please.'] },
      { intent: 'add_topic', title_en: 'Cafe order', key_phrases_en: ['Iced latte please.'] },
      { intent: 'add_topic', title_en: 'Cafe order', goal_en: 'Order coffee', key_phrases_en: [] },
      {
        intent: 'add_topic',
        title_en: 'Cafe order',
        goal_en: 'Order coffee',
        key_phrases_en: ['1', '2', '3', '4', '5', '6'],
      },
      { intent: 'add_topic', title_en: '카페 주문', goal_en: 'Order coffee', key_phrases_en: ['One coffee please.'] },
    ];
    env.store.resetWrites();
    for (const payload of badPayloads) {
      scriptTool(env, 'propose_plan_change', payload);
      const { status, body } = await chat(client, '토픽 추가해줘');
      expect(status).toBe(200);
      expect(body.card).toBeUndefined();
    }
    expect(writesUnder(env, '/plan_changes/')).toBe(0);
    expect(writesUnder(env, '/plan/')).toBe(0);
  });
});

describe('acceptance 4: revert add_topic before reaching vs 409 after passing', () => {
  it('reverts an un-passed topic cleanly, restores original next lesson, and allows chat undo card', async () => {
    const { env, client } = await setup();
    await setCompletedCalls(env, 1); // index 1 (Static 2)
    const staticTitle2 = loadCurriculum('us_travel')[1]?.title_en;

    const res = await proposeTopic(env, client);
    const id = changeIdOf(res);
    expect((await client.post(`/api/coach/changes/${id}/approve`, {})).status).toBe(200);
    expect(((await (await client.get('/api/home')).json()) as HomeResponse).lesson_title_en).toBe(RESTAURANT_DRAFT.title_en);

    // 채팅 「되돌려」도 add_topic 되돌리기 카드를 돌려준다.
    const undoChat = await chat(client, '되돌려');
    expect(undoChat.body.card).toMatchObject({ kind: 'undo', change_id: id });

    env.store.resetWrites();
    const revertRes = await client.post(`/api/coach/changes/${id}/revert`, {});
    expect(revertRes.status).toBe(200);
    expect(await revertRes.json()).toEqual({
      plan: { curriculum_id: 'us_travel', next_lesson_index: 1, lessons_per_call: 1, curriculum_done: false },
    });
    expect(writesUnder(env, '/progress/')).toBe(0);
    expect((planOf(env).custom_topics as CustomTopic[])).toEqual([]);
    const changeDoc = env.store.peek(`accounts/${COACH_UID}/plan_changes/${id}`) as Record<string, unknown>;
    expect(changeDoc.status).toBe('reverted');
    expect(((await (await client.get('/api/home')).json()) as HomeResponse).lesson_title_en).toBe(staticTitle2);
  });

  it('returns 409 when reverting an already-passed topic and keeps it in Plan', async () => {
    const { env, client } = await setup();
    await setCompletedCalls(env, 1); // curIdx = 1
    const res = await proposeTopic(env, client);
    const id = changeIdOf(res);
    expect((await client.post(`/api/coach/changes/${id}/approve`, {})).status).toBe(200);

    await setCompletedCalls(env, 2); // 토픽(index 1)을 이미 지나 curIdx = 2
    const revertRes = await client.post(`/api/coach/changes/${id}/revert`, {});
    expect(revertRes.status).toBe(409);
    expect((planOf(env).custom_topics as CustomTopic[])).toHaveLength(1);

    // 채팅 「되돌려」도 닿은 뒤엔 안내만 하고 카드를 만들지 않는다.
    const undoChat = await chat(client, '되돌려');
    expect(undoChat.body.card).toBeUndefined();
    expect(undoChat.body.reply).toContain('지나');
  });
});

describe('edge cases for add_topic', () => {
  it('adds after the end of a completed list (re-anchoring when raw > curIdx), and blocks revert once that final topic is completed', async () => {
    const { env, client } = await setup();
    const staticLen = loadCurriculum('us_travel').length;
    await setCompletedCalls(env, staticLen + 3); // raw = 16 > 13 (이미 완료 넘침)

    const homeDone = (await (await client.get('/api/home')).json()) as HomeResponse;
    expect(homeDone.curriculum_done).toBe(true);

    const res = await proposeTopic(env, client);
    const id = changeIdOf(res);
    expect((await client.post(`/api/coach/changes/${id}/approve`, {})).status).toBe(200);

    // 기준점이 curIdx=13, anchor_completed_calls=16으로 재설정돼 새 토픽(index 13)이 다음 과가 된다.
    expect(planOf(env)).toMatchObject({ anchor_lesson_index: staticLen, anchor_completed_calls: staticLen + 3 });
    const homeAfter = (await (await client.get('/api/home')).json()) as HomeResponse;
    expect(homeAfter.curriculum_done).toBe(false);
    expect(homeAfter.next_lesson_index).toBe(staticLen);
    expect(homeAfter.lesson_title_en).toBe(RESTAURANT_DRAFT.title_en);

    // 아직 통화 전이면 되돌리기 허용; 통화 1회 완료해 토픽까지 끝내면 409
    await setCompletedCalls(env, staticLen + 4);
    expect(((await (await client.get('/api/home')).json()) as HomeResponse).curriculum_done).toBe(true);
    expect((await client.post(`/api/coach/changes/${id}/revert`, {})).status).toBe(409);
  });

  it('transaction race with normal-call review retries and inserts at the updated curIdx', async () => {
    const { env, client } = await setup();
    const res = await proposeTopic(env, client);
    const id = changeIdOf(res);

    let injected = false;
    let attempts = 0;
    const racing: Db = Object.create(env.store) as Db;
    racing.runTransaction = <T>(fn: (tx: DbTransaction) => Promise<T>) =>
      env.store.runTransaction(async (tx) => {
        attempts += 1;
        const wrapped: DbTransaction = {
          get: async (p) => {
            const v = await tx.get(p);
            if (!injected && p === progressDocPath(COACH_UID, 'us_travel')) {
              injected = true;
              await env.store.update(p, { completed_calls: 2 });
            }
            return v;
          },
          countWhere: (p, f, v) => tx.countWhere(p, f, v),
          create: (p, d) => tx.create(p, d),
          set: (p, d) => tx.set(p, d),
          update: (p, d) => tx.update(p, d),
        };
        return fn(wrapped);
      });

    const approved = await approvePlanChange({ db: racing, clock: env.clock }, COACH_UID, id, { viaQuickReply: false });
    expect(attempts).toBe(2);
    // 재시도 후 completed_calls=2 기준으로 index 2(insert_after_index=1)에 들어간다.
    expect(approved.plan.custom_topics[0]?.insert_after_index).toBe(1);
    expect(((await (await client.get('/api/home')).json()) as HomeResponse)).toMatchObject({
      next_lesson_index: 2,
      lesson_title_en: RESTAURANT_DRAFT.title_en,
    });
  });

  it('approving the same add_topic card twice returns 409 on the second attempt', async () => {
    const { env, client } = await setup();
    const res = await proposeTopic(env, client);
    const id = changeIdOf(res);
    expect((await client.post(`/api/coach/changes/${id}/approve`, {})).status).toBe(200);
    const second = await client.post(`/api/coach/changes/${id}/approve`, {});
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe('INVALID_TRANSITION');
  });

  it('allows adding another topic after reverting 1 of 3 topics', async () => {
    const { env, client } = await setup();
    const ids: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const r = await proposeTopic(env, client, { title_en: `T${i}`, goal_en: `G${i}`, key_phrases_en: [`P${i}`] });
      ids.push(changeIdOf(r));
      expect((await client.post(`/api/coach/changes/${changeIdOf(r)}/approve`, {})).status).toBe(200);
    }
    expect((await client.post(`/api/coach/changes/${ids[0]}/revert`, {})).status).toBe(200);
    expect((planOf(env).custom_topics as CustomTopic[])).toHaveLength(2);

    const fourth = await proposeTopic(env, client, { title_en: 'T4', goal_en: 'G4', key_phrases_en: ['P4'] });
    expect((await client.post(`/api/coach/changes/${changeIdOf(fourth)}/approve`, {})).status).toBe(200);
    expect((planOf(env).custom_topics as CustomTopic[])).toHaveLength(3);
  });

  it('keeps an existing later custom topic between the same static lessons when inserting a new topic earlier', async () => {
    const { env, client } = await setup();
    const staticLessons = loadCurriculum('us_travel');
    // Static[0], Static[1], TopicLater, Static[2]... 위치(curIdx=2)에 먼저 추가
    await setCompletedCalls(env, 2);
    const laterRes = await proposeTopic(env, client, { title_en: 'Later Topic', goal_en: 'G', key_phrases_en: ['P'] });
    expect((await client.post(`/api/coach/changes/${changeIdOf(laterRes)}/approve`, {})).status).toBe(200);

    // set_lesson 1과(curIdx=0)로 이동한 뒤 새 토픽 추가
    const jump = await propose(env, client, { intent: 'set_lesson', lesson_number: 1 }, '1과로 가줘');
    expect((await client.post(`/api/coach/changes/${changeIdOf(jump)}/approve`, {})).status).toBe(200);
    const frontRes = await proposeTopic(env, client, { title_en: 'Front Topic', goal_en: 'G2', key_phrases_en: ['P2'] });
    expect((await client.post(`/api/coach/changes/${changeIdOf(frontRes)}/approve`, {})).status).toBe(200);

    // Front Topic은 index 0, Static[0]은 index 1, Static[1]은 index 2, Later Topic은 여전히 Static[1] 뒤 index 3!
    // set_lesson 승인 시 anchor_completed_calls=2가 됐으므로 completed_calls=4 → index 2, 5 → index 3, 6 → index 4.
    const state = (await (await client.get('/api/coach/state')).json()) as CoachState;
    expect(state.custom_topics?.map((t) => [t.lesson_number, t.title_en])).toEqual([
      [1, 'Front Topic'],
      [4, 'Later Topic'],
    ]);
    await setCompletedCalls(env, 4); // 0 + (4 - 2) = index 2 -> Static[1]
    expect(((await (await client.get('/api/home')).json()) as HomeResponse).lesson_title_en).toBe(staticLessons[1]?.title_en);
    await setCompletedCalls(env, 5); // index 3 -> Later Topic
    expect(((await (await client.get('/api/home')).json()) as HomeResponse).lesson_title_en).toBe('Later Topic');
    await setCompletedCalls(env, 6); // index 4 -> Static[2]
    expect(((await (await client.get('/api/home')).json()) as HomeResponse).lesson_title_en).toBe(staticLessons[2]?.title_en);
  });

  it('add_topic revert is not restricted to the most recent approved change', async () => {
    const { env, client } = await setup();
    const tRes = await proposeTopic(env, client);
    const topicChangeId = changeIdOf(tRes);
    expect((await client.post(`/api/coach/changes/${topicChangeId}/approve`, {})).status).toBe(200);

    env.clock.advanceBy(1000);
    const paceRes = await propose(env, client, { intent: 'set_pace', days: 2 }, '통화당 2과로 바꿔줘');
    expect((await client.post(`/api/coach/changes/${changeIdOf(paceRes)}/approve`, {})).status).toBe(200);

    // add_topic 뒤에 set_pace가 승인됐어도 add_topic 되돌리기는 성공한다.
    expect((await client.post(`/api/coach/changes/${topicChangeId}/revert`, {})).status).toBe(200);
    expect((planOf(env).custom_topics as CustomTopic[])).toEqual([]);
    expect(planOf(env).lessons_per_call).toBe(2);
  });
});
