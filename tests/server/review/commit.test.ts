import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextLessonIndex } from '../../../server/domain/lessonPace.js';
import { PlanSchema } from '../../../server/lib/schema/index.js';
import { planDocPath } from '../../../server/modules/plan/defaults.js';
import type { Plan } from '../../../shared/types/entities.js';
import { seedEndedCallWithAudio } from '../../helpers/audioFixtures.js';
import { readCall, seedCallReadyAccount, seedMistake } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { closeAll, endCall, transcriptOf } from '../../helpers/endFixtures.js';
import { opsAlertCodes } from '../../helpers/mediaFixtures.js';
import {
  askedOf,
  commit,
  fallback,
  known,
  mistakeOf,
  mistakesOf,
  output,
  progressOf,
  seedReviewableCall,
  setLessonsPerCall,
  turns,
  verbatim,
} from '../../helpers/reviewFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
  envs.push(env);
  return env;
};

const TALK = turns(['ai', 'How was your trip?'], ['user', 'I go to the airport yesterday'], ['ai', 'Nice.'], ['user', 'I want check in please']);
const GRAMMAR_ITEM = {
  type: 'grammar' as const,
  user_phrase: 'I go to the airport yesterday',
  natural_phrase: 'I went to the airport yesterday',
  reason_ko: '과거 시제',
  evidence: 'I go to the airport yesterday',
};

const planWrites = (env: TestEnv): number => env.store.writes.filter((write) => write.path.includes('/plan/')).length;

describe('qualified commit: Progress only, Plan read-only (acceptance 1)', () => {
  it('advances Progress by one call and lessons_per_call lessons; Plan gets 0 writes; next_lesson_index moves by lessons_per_call', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    await setLessonsPerCall(env, account.uid, 2);
    const plan = PlanSchema.parse(env.store.peek(planDocPath(account.uid, 'us_travel'))) as Plan;
    const before = nextLessonIndex(plan, progressOf(env, account.uid), 40).index;
    const call = await seedReviewableCall(env, account.uid);
    env.store.resetWrites();

    const result = await commit(env, account.uid, call.call_id, { build: verbatim(TALK), analysis: { output: output({ items: [GRAMMAR_ITEM] }), cost_usd: 0.002, knownMistakes: [] }, sttCostUsd: 0.001 });

    expect(result).toMatchObject({ committed: true, qualified: true, new_mistakes: 1 });
    const progress = progressOf(env, account.uid);
    expect(progress.completed_calls).toBe(1);
    expect(progress.completed_lesson_count).toBe(2);
    expect(progress.last_normal_call_at?.toMillis()).toBe(call.ended_at?.toMillis());
    expect(nextLessonIndex(plan, progress, 40).index).toBe(before + 2);
    expect(planWrites(env)).toBe(0);
    const reviewed = await readCall(env, account.uid, call.call_id);
    expect(reviewed).toMatchObject({ status: 'reviewed', qualified: true, user_turns: 2, review_cost_usd: 0.002 });
    expect(reviewed.cost_usd).toBeCloseTo(0.01 + 0.001 + 0.002);
    const [mistake] = await mistakesOf(env, account.uid);
    expect(mistake).toMatchObject({ origin: 'normal_call', status: 'due_lecture', source_call_id: call.call_id, category: 'grammar' });
    expect(mistake?.recent_events).toEqual([expect.objectContaining({ from: null, to: 'due_lecture', trigger: 'review_new' })]);
  });

  it('limit_reached of 3 minutes or more is a normal call', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedReviewableCall(env, account.uid, { end_reason: 'limit_reached', duration_sec: 180 });
    expect(await commit(env, account.uid, call.call_id, { build: verbatim(TALK) })).toMatchObject({ committed: true, qualified: true });
    expect(progressOf(env, account.uid).completed_calls).toBe(1);
  });
});

describe('unqualified commit (acceptance 2)', () => {
  const cases: Array<[string, Parameters<typeof seedReviewableCall>[2]]> = [
    ['179 seconds', { duration_sec: 179 }],
    ['network_drop over 3 minutes', { status: 'ended_interrupted', end_reason: 'network_drop', duration_sec: 300 }],
    ['server_restart over 3 minutes', { status: 'ended_interrupted', end_reason: 'server_restart', duration_sec: 300 }],
    ['engine_error over 3 minutes', { status: 'ended_interrupted', end_reason: 'engine_error', duration_sec: 300 }],
  ];
  for (const [name, overrides] of cases) {
    it(`${name}: qualified=false, new mistakes origin=interrupted only, no progress, due_call attempt not counted`, async () => {
      const env = makeEnv();
      const account = await seedCallReadyAccount(env);
      const target = await seedMistake(env, account.uid, { natural_phrase: 'I would like to check in', user_phrase: 'I want check in' });
      const call = await seedReviewableCall(env, account.uid, { ...overrides, retrieval_targets: [target.mistake_id] });
      const list = turns(['system_nudge', 'Ask the coach about a hotel.'], ['ai', 'You are at the front desk.'], ['user', 'I would like to check in'], ['user', 'I go to the airport yesterday']);
      const result = await commit(env, account.uid, call.call_id, {
        build: verbatim(list),
        analysis: {
          output: output({
            items: [GRAMMAR_ITEM],
            retrieval_results: [{ mistake_id: target.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' }],
          }),
          cost_usd: 0,
          knownMistakes: known(target),
        },
      });
      expect(result).toMatchObject({ committed: true, qualified: false, graduated: 0, new_mistakes: 1 });
      const created = (await mistakesOf(env, account.uid)).filter((m) => m.mistake_id !== target.mistake_id);
      expect(created.map((m) => m.origin)).toEqual(['interrupted']);
      const after = await mistakeOf(env, account.uid, target.mistake_id);
      expect(after).toMatchObject({ status: 'due_call', unaided_retry: false, last_tested_at: null, last_tested_call_id: null });
      expect(progressOf(env, account.uid).completed_calls).toBe(0);
      expect((await readCall(env, account.uid, call.call_id)).qualified).toBe(false);
    });
  }

  it('180 seconds is the boundary for a normal call', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedReviewableCall(env, account.uid, { duration_sec: 180 });
    expect(await commit(env, account.uid, call.call_id, { build: verbatim(TALK) })).toMatchObject({ qualified: true });
  });

  it('no material means qualified=false even for a long ended call', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedReviewableCall(env, account.uid, { duration_sec: 400 });
    expect(await commit(env, account.uid, call.call_id, { build: verbatim([]), hasMaterial: false })).toMatchObject({ qualified: false });
  });
});

describe('atomic single commit (acceptance 3, in-memory; emulator version in tests/emu)', () => {
  it('two commits racing on the same call count progress and mistakes once', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedReviewableCall(env, account.uid);
    const args = { build: verbatim(TALK), analysis: { output: output({ items: [GRAMMAR_ITEM] }), cost_usd: 0, knownMistakes: [] } };
    const results = await Promise.all([commit(env, account.uid, call.call_id, args), commit(env, account.uid, call.call_id, args)]);
    expect(results.filter((r) => r.committed)).toHaveLength(1);
    expect(progressOf(env, account.uid).completed_calls).toBe(1);
    expect(await mistakesOf(env, account.uid)).toHaveLength(1);
    // 이미 reviewed면 아무것도 쓰지 않는다.
    env.store.resetWrites();
    expect(await commit(env, account.uid, call.call_id, args)).toEqual({ committed: false });
    expect(env.store.writes).toHaveLength(0);
  });

  it('a schema-invalid write fails the whole transaction (nothing is swallowed)', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedReviewableCall(env, account.uid);
    const bad = { ...GRAMMAR_ITEM, natural_phrase: '' };
    // LLM 출력은 Zod로 거르므로 여기서는 저장 직전 검증을 흉내 낸다: 빈 정답은 MistakeSchema가 거부한다.
    await expect(
      commit(env, account.uid, call.call_id, { build: verbatim(TALK), analysis: { output: output({ items: [bad] }), cost_usd: 0, knownMistakes: [] } }),
    ).rejects.toThrow();
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('ended');
    expect(transcriptOf(env, account.uid, call.call_id)).toBeNull();
  });
});

describe('live_fallback (acceptance 5)', () => {
  it('commit ignores analysis on a live_fallback transcript: 0 mistakes, 0 asked, 0 graduations', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const target = await seedMistake(env, account.uid, { natural_phrase: 'I would like to check in' });
    const call = await seedReviewableCall(env, account.uid, { retrieval_targets: [target.mistake_id] });
    const list = turns(['ai', 'Front desk.'], ['user', 'I would like to check in'], ['user', 'I go to the airport yesterday']);
    const result = await commit(env, account.uid, call.call_id, {
      build: fallback(list),
      analysis: {
        output: output({ items: [GRAMMAR_ITEM], retrieval_results: [{ mistake_id: target.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' }] }),
        cost_usd: 0,
        knownMistakes: known(target),
      },
    });
    expect(result).toMatchObject({ committed: true, new_mistakes: 0, graduated: 0, asked_phrases: 0 });
    expect(await mistakesOf(env, account.uid)).toHaveLength(1);
    expect((await mistakeOf(env, account.uid, target.mistake_id)).status).toBe('due_call');
    expect(await askedOf(env, account.uid)).toHaveLength(0);
  });

  it('end to end: STT failure → no review LLM call, no mistakes, exactly one STT_FAILED alert', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    env.stt.configure({ script: () => { throw new Error('stt down'); } });
    expect((await endCall(env, account.uid, call.call_id)).json).toEqual({ review: 'reviewed' });
    expect(transcriptOf(env, account.uid, call.call_id)?.source).toBe('live_fallback');
    expect(env.llm.generateJsonCalls).toHaveLength(0);
    expect(await mistakesOf(env, account.uid)).toHaveLength(0);
    expect(opsAlertCodes(env).filter((code) => code === 'STT_FAILED')).toHaveLength(1);
  });
});

describe('end to end with the review LLM', () => {
  it('/end runs STT once and the review LLM once, records review cost and the call total, and caches the LLM result for retries', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, { live_cost_usd: 0.05 });
    env.llm.setGenerateJson(() => ({
      data: output({ items: [{ type: 'grammar', user_phrase: 'word1', natural_phrase: 'a word', reason_ko: '시험', evidence: 'word1' }] }),
      cost_usd: 0.004,
    }));
    expect((await endCall(env, account.uid, call.call_id)).json).toEqual({ review: 'reviewed' });
    expect(env.llm.generateJsonCalls).toHaveLength(1);
    expect(env.llm.generateJsonCalls[0]?.role).toBe('review');
    const reviewed = await readCall(env, account.uid, call.call_id);
    expect(reviewed.review_cost_usd).toBeCloseTo(0.004);
    expect(reviewed.cost_usd).toBeCloseTo(0.05 + 0.001 + 0.004);
    expect(await mistakesOf(env, account.uid)).toHaveLength(1);
    // 로그에 전사·실수 본문이 없다.
    expect(env.logs.join('\n')).not.toContain('a word');
  });

  it('an invalid LLM answer is retried once; two invalid answers leave the call pending for reviews/run', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    let calls = 0;
    env.llm.setGenerateJson(() => {
      calls += 1;
      return { data: { items: 'nope' }, cost_usd: 0 };
    });
    expect((await endCall(env, account.uid, call.call_id)).json).toEqual({ review: 'pending' });
    expect(calls).toBe(2);
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('ended');
  });
});
