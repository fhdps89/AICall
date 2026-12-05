import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import type { BuiltInstruction } from '../../../server/adapters/liveEngine.js';
import { setValidated } from '../../../server/lib/firestore.js';
import { PlanSchema, ProgressSchema } from '../../../server/lib/schema/index.js';
import { hashInstruction } from '../../../server/modules/call/instructionBuilder.js';
import {
  PREPARE_CACHE_TTL_MS,
  PrepareCache,
  lessonContentHash,
  prepareCacheKey,
  retrievalTargetsHash,
  type PrepareKeyParts,
} from '../../../server/modules/call/prepareCache.js';
import { createDefaultPlan, planDocPath } from '../../../server/modules/plan/defaults.js';
import { createEmptyProgress, progressDocPath } from '../../../server/modules/review/progressDefaults.js';
import type { PrepareCallResponse } from '../../../shared/types/api.js';
import { newUlid } from '../../../server/lib/ulid.js';
import type { Account, CustomTopic } from '../../../shared/types/entities.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { readCall, seedCallReadyAccount, seedLecture, seedMistake, seedUsage } from '../../helpers/callFixtures.js';

const NOW = '2026-12-03T01:00:00.000Z';
const TODAY = '2026-12-03';

const open: AuthedRequest[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((client) => client.close()));
});

const BASE_PARTS: PrepareKeyParts = {
  curriculum_id: 'us_travel',
  next_lesson_index: 0,
  lesson_completed: false,
  lesson_count: 13,
  lesson_hash: lessonContentHash({ title_en: 'T', goal_en: 'G', key_phrases_en: ['P'] }),
  anchor_lesson_index: 0,
  anchor_completed_calls: 0,
  lessons_per_call: 1,
  completed_calls: 0,
  targets_hash: retrievalTargetsHash([]),
};

const INSTRUCTION: BuiltInstruction = { text: 'x', hash: 'h', tokens: 10, kickoff_text: 'k' };

function entry(clock: FixedClock, parts: PrepareKeyParts = BASE_PARTS) {
  return { key: prepareCacheKey(parts), parts, instruction: INSTRUCTION, targets: [], preparedMs: clock.now().getTime() };
}

describe('prepareCache unit: key and hash', () => {
  it('the same parts give the same key; every single part changes the key', () => {
    expect(prepareCacheKey({ ...BASE_PARTS })).toBe(prepareCacheKey(BASE_PARTS));
    const variants: Array<Partial<PrepareKeyParts>> = [
      { curriculum_id: 'opic' },
      { next_lesson_index: 1 },
      { lesson_completed: true },
      { lesson_count: 14 },
      { lesson_hash: lessonContentHash({ title_en: 'T2', goal_en: 'G', key_phrases_en: ['P'] }) },
      { anchor_lesson_index: 1 },
      { anchor_completed_calls: 1 },
      { lessons_per_call: 2 },
      { completed_calls: 1 },
      { targets_hash: retrievalTargetsHash([{ mistake_id: 'm1', natural_phrase: 'p' }]) },
    ];
    const keys = new Set([prepareCacheKey(BASE_PARTS), ...variants.map((v) => prepareCacheKey({ ...BASE_PARTS, ...v }))]);
    expect(keys.size).toBe(variants.length + 1);
    expect(prepareCacheKey(BASE_PARTS)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('target hash changes with id, phrase or order; empty list is stable', () => {
    const a = { mistake_id: 'm1', natural_phrase: "I'd like to check in" };
    const b = { mistake_id: 'm2', natural_phrase: 'Could I get a window seat?' };
    expect(retrievalTargetsHash([])).toBe(retrievalTargetsHash([]));
    expect(retrievalTargetsHash([a, b])).toBe(retrievalTargetsHash([{ ...a }, { ...b }]));
    expect(retrievalTargetsHash([a, b])).not.toBe(retrievalTargetsHash([b, a]));
    expect(retrievalTargetsHash([a])).not.toBe(retrievalTargetsHash([{ ...a, mistake_id: 'm9' }]));
    expect(retrievalTargetsHash([a])).not.toBe(retrievalTargetsHash([{ ...a, natural_phrase: "I'd like to check out" }]));
  });
});

describe('prepareCache unit: expiry by time comparison at lookup (no timer)', () => {
  it('10 minutes minus 1 ms is a hit; exactly 10 minutes is expired and the entry is dropped', () => {
    const clock = new FixedClock(NOW);
    const cache = new PrepareCache(clock);
    const start = clock.now().getTime();
    cache.put('u1', entry(clock));
    clock.set(start + PREPARE_CACHE_TTL_MS - 1);
    expect(cache.lookup('u1', prepareCacheKey(BASE_PARTS)).status).toBe('hit');
    clock.set(start + PREPARE_CACHE_TTL_MS);
    expect(cache.lookup('u1', prepareCacheKey(BASE_PARTS)).status).toBe('expired');
    expect(cache.size).toBe(0);
    expect(cache.lookup('u1', prepareCacheKey(BASE_PARTS)).status).toBe('miss');
  });

  it('a different key is stale and drops the old entry; uids do not share entries', () => {
    const clock = new FixedClock(NOW);
    const cache = new PrepareCache(clock);
    cache.put('u1', entry(clock));
    expect(cache.lookup('u2', prepareCacheKey(BASE_PARTS)).status).toBe('miss');
    expect(cache.lookup('u1', prepareCacheKey({ ...BASE_PARTS, completed_calls: 1 })).status).toBe('stale');
    expect(cache.lookup('u1', prepareCacheKey(BASE_PARTS)).status).toBe('miss');
  });

  it('schedules no timer; expired entries of other users are swept only when put() compares times', () => {
    vi.useFakeTimers();
    const clock = new FixedClock(NOW);
    const cache = new PrepareCache(clock);
    cache.put('u1', entry(clock));
    expect(vi.getTimerCount()).toBe(0);
    clock.advanceBy(PREPARE_CACHE_TTL_MS);
    vi.advanceTimersByTime(PREPARE_CACHE_TTL_MS * 2);
    expect(cache.size).toBe(1); // 아무도 조회하지 않으면 그대로 있다(타이머로 지우지 않음)
    cache.put('u2', entry(clock));
    expect(cache.size).toBe(1); // u1은 put의 시각 비교로 지워졌다
    expect(cache.lookup('u2', prepareCacheKey(BASE_PARTS)).status).toBe('hit');
  });
});

// --- API-09와 통화 시작(API-10) ---

async function setup(env: TestEnv = createTestEnv({ now: NOW })): Promise<{ env: TestEnv; account: Account; client: AuthedRequest }> {
  const account = await seedCallReadyAccount(env);
  const client = await env.authedRequest(account.uid);
  open.push(client);
  return { env, account, client };
}

async function prepare(client: AuthedRequest): Promise<PrepareCallResponse> {
  const response = await client.post('/api/calls/prepare', {});
  expect(response.status).toBe(200);
  return (await response.json()) as PrepareCallResponse;
}

async function startCall(client: AuthedRequest): Promise<string> {
  const response = await client.post('/api/calls', {});
  expect(response.status).toBe(201);
  return ((await response.json()) as { call_id: string }).call_id;
}

async function setPlan(
  env: TestEnv,
  account: Account,
  patch: { anchor_lesson_index?: number; anchor_completed_calls?: number; lessons_per_call?: 1 | 2 | 3; custom_topics?: CustomTopic[] },
) {
  const plan = { ...createDefaultPlan(account.uid, account.active_curriculum, env.clock), ...patch };
  await setValidated(env.store, PlanSchema, planDocPath(account.uid, account.active_curriculum), plan);
}

async function setCompletedCalls(env: TestEnv, account: Account, completed: number) {
  const progress = { ...createEmptyProgress(account.uid, account.active_curriculum, env.clock), completed_calls: completed };
  await setValidated(env.store, ProgressSchema, progressDocPath(account.uid, account.active_curriculum), progress);
}

function createdLog(env: TestEnv): Record<string, unknown> | undefined {
  // 로거는 extra를 최상위 필드로 펼친다.
  return env.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.stage === 'call_created').at(-1);
}

describe('API-09 POST /api/calls/prepare', () => {
  it('returns {instruction_tokens, cache_key} from Llm.countTokens and writes nothing to Firestore', async () => {
    const { env, client } = await setup();
    env.llm.setCountTokens(() => 777);
    const writesBefore = env.store.writes.length;
    const body = await prepare(client);
    expect(body.instruction_tokens).toBe(777);
    expect(body.cache_key).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(body).sort()).toEqual(['cache_key', 'instruction_tokens']);
    expect(env.llm.countTokensCalls).toHaveLength(1);
    expect(env.store.writes.length).toBe(writesBefore);
  });

  it('a second prepare within 10 minutes with the same inputs reuses the cache (no new countTokens, same key)', async () => {
    const { env, client } = await setup();
    const first = await prepare(client);
    env.llm.setCountTokens(() => 9999);
    env.clock.advanceBy(60_000);
    const second = await prepare(client);
    expect(second).toEqual(first);
    expect(env.llm.countTokensCalls).toHaveLength(1);
  });

  it('QA 확인(비용): 홈을 5번 새로 열어도 Gemini는 countTokens 1회뿐이고(무료 API), 생성·코치 호출과 Firestore 쓰기는 0이다', async () => {
    const { env, client } = await setup();
    const writesBefore = env.store.writes.length;
    for (let reload = 0; reload < 5; reload += 1) {
      env.clock.advanceBy(30_000);
      await prepare(client);
    }
    expect(env.llm.countTokensCalls).toHaveLength(1);
    expect(env.llm.generateJsonCalls).toHaveLength(0);
    expect(env.llm.chatCalls).toHaveLength(0);
    expect(env.store.writes.length).toBe(writesBefore);
  });

  it('403 without recording consent; 429 CAP_CALL_STARTS at the start cap, still with zero writes', async () => {
    const env = createTestEnv({ now: NOW });
    const noConsent = await env.seedAccount();
    const c1 = await env.authedRequest(noConsent.uid);
    open.push(c1);
    expect((await c1.post('/api/calls/prepare', {})).status).toBe(403);

    const { account, client } = await setup(env);
    await seedUsage(env, account.uid, TODAY, { starts: 8 });
    const writesBefore = env.store.writes.length;
    const response = await client.post('/api/calls/prepare', {});
    expect(response.status).toBe(429);
    expect(((await response.json()) as { error: string }).error).toBe('CAP_CALL_STARTS');
    expect(env.store.writes.length).toBe(writesBefore);
    expect(env.llm.countTokensCalls).toHaveLength(0);
  });

  it('429 CAP_CALL_SEC when less than 60 s of the daily limit is left (59 s left → 429, 60 s left → 200), zero writes and no countTokens on 429', async () => {
    const env = createTestEnv({ now: NOW });
    const { account, client } = await setup(env);
    await seedUsage(env, account.uid, TODAY, { used: 1800 - 59 }); // test 계정 하루 1800초
    const writesBefore = env.store.writes.length;
    const rejected = await client.post('/api/calls/prepare', {});
    expect(rejected.status).toBe(429);
    expect(((await rejected.json()) as { error: string }).error).toBe('CAP_CALL_SEC');
    expect(env.store.writes.length).toBe(writesBefore);
    expect(env.llm.countTokensCalls).toHaveLength(0);
    await seedUsage(env, account.uid, TODAY, { used: 1800 - 60 });
    expect((await client.post('/api/calls/prepare', {})).status).toBe(200);
  });

  it('rejects a non-empty body (400)', async () => {
    const { client } = await setup();
    expect((await client.post('/api/calls/prepare', { lesson: 3 })).status).toBe(400);
  });
});

describe('acceptance 1: the call start discards a prepared instruction whose inputs changed', () => {
  it('unchanged inputs: the call uses the prepared instruction (no second countTokens, same hash and tokens)', async () => {
    const { env, account, client } = await setup();
    env.llm.setCountTokens(() => 500);
    await prepare(client);
    const preparedText = env.llm.countTokensCalls[0]?.text ?? '';
    env.llm.setCountTokens(() => 600);
    const callId = await startCall(client);
    expect(env.llm.countTokensCalls).toHaveLength(1);
    const call = await readCall(env, account.uid, callId);
    expect(call.instruction_hash).toBe(hashInstruction(preparedText));
    expect(call.instruction_tokens).toBe(500);
    expect(createdLog(env)?.prepare_cache).toBe('hit');
  });

  it('Plan anchor changed after prepare: old cache dropped, the call gets the new lesson instruction', async () => {
    const { env, account, client } = await setup();
    await prepare(client);
    expect(env.llm.countTokensCalls[0]?.text).toContain('Lesson 1 of 13');
    await setPlan(env, account, { anchor_lesson_index: 4 });
    const callId = await startCall(client);
    expect(env.llm.countTokensCalls).toHaveLength(2);
    const rebuilt = env.llm.countTokensCalls[1]?.text ?? '';
    expect(rebuilt).toContain('Lesson 5 of 13');
    expect((await readCall(env, account.uid, callId)).instruction_hash).toBe(hashInstruction(rebuilt));
    expect(createdLog(env)?.prepare_cache).toBe('stale');
    // 버린 캐시는 다시 쓰지 않는다: 다음 prepare는 새 키로 다시 조립한다.
    const again = await prepare(client);
    expect(env.llm.countTokensCalls).toHaveLength(3);
    expect(again.cache_key).not.toBe('');
  });

  it('completed_calls changed after prepare (a call was reviewed): rebuilt with the next lesson', async () => {
    const { env, account, client } = await setup();
    const before = await prepare(client);
    await setCompletedCalls(env, account, 1);
    const callId = await startCall(client);
    const rebuilt = env.llm.countTokensCalls[1]?.text ?? '';
    expect(rebuilt).toContain('Lesson 2 of 13');
    expect((await readCall(env, account.uid, callId)).instruction_hash).toBe(hashInstruction(rebuilt));
    const after = await prepare(client);
    expect(after.cache_key).not.toBe(before.cache_key);
  });

  it('lessons_per_call changed after prepare: rebuilt at the recomputed next_lesson_index', async () => {
    const { env, account, client } = await setup();
    await setCompletedCalls(env, account, 1);
    await prepare(client);
    expect(env.llm.countTokensCalls[0]?.text).toContain('Lesson 2 of 13');
    await setPlan(env, account, { lessons_per_call: 3 });
    await startCall(client);
    expect(env.llm.countTokensCalls[1]?.text).toContain('Lesson 4 of 13');
    expect(createdLog(env)?.prepare_cache).toBe('stale');
  });

  it('anchor point moved but next_lesson_index stays the same: still a different key (Plan anchor is part of the key)', async () => {
    const { env, account, client } = await setup();
    await setCompletedCalls(env, account, 2);
    const before = await prepare(client); // 0 + (2-0)*1 = 2
    await setPlan(env, account, { anchor_lesson_index: 1, anchor_completed_calls: 1 }); // 1 + (2-1)*1 = 2
    await startCall(client);
    expect(createdLog(env)?.prepare_cache).toBe('stale');
    expect(env.llm.countTokensCalls[1]?.text).toContain('Lesson 3 of 13');
    expect((await prepare(client)).cache_key).not.toBe(before.cache_key);
  });
});

describe('edge cases', () => {
  it('cache 10-minute expiry: 9:59.999 after prepare is a hit, 10:00.000 is rebuilt', async () => {
    const a = await setup();
    const t0 = a.env.clock.now().getTime();
    await prepare(a.client);
    a.env.clock.set(t0 + PREPARE_CACHE_TTL_MS - 1);
    await startCall(a.client);
    expect(a.env.llm.countTokensCalls).toHaveLength(1);
    expect(createdLog(a.env)?.prepare_cache).toBe('hit');

    const b = await setup(createTestEnv({ now: NOW }));
    const t1 = b.env.clock.now().getTime();
    await prepare(b.client);
    b.env.clock.set(t1 + PREPARE_CACHE_TTL_MS);
    await startCall(b.client);
    expect(b.env.llm.countTokensCalls).toHaveLength(2);
    expect(createdLog(b.env)?.prepare_cache).toBe('expired');
  });

  it('right after switching to another list: the old list cache is dropped and the call uses the new list', async () => {
    const { env, account, client } = await setup();
    const usTravel = await prepare(client);
    await env.store.update(`accounts/${account.uid}`, { active_curriculum: 'opic', active_curriculum_changed_at: Timestamp.fromDate(env.clock.now()) });
    await setValidated(env.store, PlanSchema, planDocPath(account.uid, 'opic'), createDefaultPlan(account.uid, 'opic', env.clock));
    await setValidated(env.store, ProgressSchema, progressDocPath(account.uid, 'opic'), createEmptyProgress(account.uid, 'opic', env.clock));
    const callId = await startCall(client);
    expect(createdLog(env)?.prepare_cache).toBe('stale');
    const call = await readCall(env, account.uid, callId);
    expect(call.curriculum_id).toBe('opic');
    expect(call.instruction_hash).toBe(hashInstruction(env.llm.countTokensCalls[1]?.text ?? ''));
    expect(env.llm.countTokensCalls[1]?.text).not.toBe(env.llm.countTokensCalls[0]?.text);
    expect((await prepare(client)).cache_key).not.toBe(usTravel.cache_key);
  });

  it('only the retrieval target hash changed (a lecture was delivered after prepare): rebuilt with the new goal', async () => {
    const { env, account, client } = await setup();
    const mistake = await seedMistake(env, account.uid, { natural_phrase: 'Could I get a window seat?' });
    await prepare(client); // 강의가 아직 없어 대상 0개
    expect(env.llm.countTokensCalls[0]?.text).toContain('RETRIEVAL GOALS: none');
    await seedLecture(env, account.uid, TODAY, { delivered_at: env.clock.now() });
    env.clock.advanceBy(1_000);
    const callId = await startCall(client);
    expect(createdLog(env)?.prepare_cache).toBe('stale');
    const rebuilt = env.llm.countTokensCalls[1]?.text ?? '';
    expect(rebuilt).toContain('Lesson 1 of 13'); // 과는 그대로
    expect(rebuilt).toContain('Could I get a window seat?');
    expect((await readCall(env, account.uid, callId)).retrieval_targets).toEqual([mistake.mistake_id]);
  });

  it('only the target phrase changed (same mistake id): rebuilt, the new phrase is in the instruction', async () => {
    const { env, account, client } = await setup();
    await seedLecture(env, account.uid, TODAY, { delivered_at: env.clock.now() });
    env.clock.advanceBy(1_000);
    const mistake = await seedMistake(env, account.uid, { natural_phrase: 'Could I get a window seat?' });
    await prepare(client);
    await env.store.update(`accounts/${account.uid}/mistakes/${mistake.mistake_id}`, { natural_phrase: 'Could I get an aisle seat?' });
    await startCall(client);
    expect(createdLog(env)?.prepare_cache).toBe('stale');
    expect(env.llm.countTokensCalls[1]?.text).toContain('Could I get an aisle seat?');
  });

  it('a call start without any prepare still builds its instruction (miss)', async () => {
    const { env, client } = await setup();
    await startCall(client);
    expect(env.llm.countTokensCalls).toHaveLength(1);
    expect(createdLog(env)?.prepare_cache).toBe('miss');
  });

  it('replacing a custom topic at the same index invalidates the cache (same index and count, different lesson content hash)', async () => {
    const { env, account, client } = await setup();
    const makeTopic = (title_en: string, goal_en: string, phrase: string): CustomTopic => ({
      topic_id: newUlid(env.clock),
      title_en,
      goal_en,
      key_phrases_en: [phrase],
      insert_after_index: -1,
      change_id: newUlid(env.clock),
      added_at: Timestamp.fromDate(env.clock.now()),
    });
    await setPlan(env, account, {
      custom_topics: [makeTopic('Restaurant reservations', 'Book a dinner table', 'I would like to book a table.')],
    });
    const first = await prepare(client);
    expect(env.llm.countTokensCalls[0]?.text).toContain('Lesson 1 of 14: Restaurant reservations');

    // 토픽을 되돌리고 같은 자리(index 0, 전체 14과)에 다른 토픽을 넣으면 캐시 키가 달라진다.
    await setPlan(env, account, {
      custom_topics: [makeTopic('Pharmacy visit', 'Buy cold medicine', 'Do you have anything for a sore throat?')],
    });
    const second = await prepare(client);
    expect(second.cache_key).not.toBe(first.cache_key);
    expect(env.llm.countTokensCalls).toHaveLength(2);
    await startCall(client);
    expect(createdLog(env)?.prepare_cache).toBe('hit');
    expect(env.llm.countTokensCalls[1]?.text).toContain('Lesson 1 of 14: Pharmacy visit');
    expect(env.llm.countTokensCalls[1]?.text).toContain('Do you have anything for a sore throat?');
  });
});
