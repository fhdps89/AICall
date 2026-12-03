import { afterEach, describe, expect, it } from 'vitest';
import { decideRetrieval } from '../../../server/modules/review/graduation.js';
import type { ReviewLlmRetrieval } from '../../../server/modules/review/reviewLlm.js';
import { readCall, seedCallReadyAccount, seedMistake } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { commit, known, mistakeOf, output, seedReviewableCall, turns, verbatim } from '../../helpers/reviewFixtures.js';

const envs: TestEnv[] = [];
afterEach(() => envs.splice(0).forEach((env) => env.dispose()));
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
  envs.push(env);
  return env;
};

const TARGET = { mistake_id: '01JZZZZZZZZZZZZZZZZZZZZZZZ', status: 'due_call' as const, unaided_retry: false, natural_phrase: 'I would like to check in' };
const SAID = 'Hi I would like to check in please';
const clean = turns(['system_nudge', 'Situation: the guest arrives at the hotel.'], ['ai', 'Welcome to the hotel. What can I do for you?'], ['user', SAID]);

const r = (outcome: ReviewLlmRetrieval['outcome'], stage: 1 | 2 | null, evidence = SAID): ReviewLlmRetrieval => ({ mistake_id: TARGET.mistake_id, outcome, stage, evidence });
const decide = (overrides: Partial<Parameters<typeof decideRetrieval>[0]> = {}) =>
  decideRetrieval({ mistake: TARGET, llm: r('self_correct', 1), turns: clean, qualified: true, transcriptSource: 'verbatim_stt', ...overrides });

describe('decideRetrieval (acceptance 4 and 9)', () => {
  it('only a verified stage-1 self_correct graduates', () => {
    const decision = decide();
    expect(decision.verdict).toBe('graduate');
    expect(decision.transition).toEqual({ from: 'due_call', to: 'graduated', unaided_retry: false, trigger: 'retrieval_stage1_pass' });
    expect(decision.result).toEqual({ mistake_id: TARGET.mistake_id, stage: 1, outcome: 'self_correct', evidence: SAID });
  });

  it('a correct answer after the stage-2 hint keeps due_call with unaided_retry=true', () => {
    const decision = decide({ llm: r('hinted_correct', 2) });
    expect(decision.verdict).toBe('retry_unaided');
    expect(decision.transition).toMatchObject({ to: 'due_call', unaided_retry: true });
  });

  it('a self_correct the model labels stage 2 is not a graduation', () => {
    expect(decide({ llm: r('self_correct', 2) }).verdict).toBe('retry_unaided');
  });

  it('blocks a pronoun-swapped copy of the answer in the previous 3 AI turns', () => {
    const parroted = turns(['ai', "You'd like to check in, right?"], ['user', SAID]);
    const decision = decide({ turns: parroted });
    expect(decision.similarity).toBeGreaterThanOrEqual(0.8);
    expect(decision.verdict).toBe('retry_unaided');
  });

  it('blocks when any server nudge turn already contains the answer', () => {
    const nudged = turns(['system_nudge', 'Target: I would like to check in'], ['ai', 'Go ahead.'], ['ai', 'Okay.'], ['ai', 'Hello.'], ['user', SAID]);
    expect(decide({ turns: nudged }).verdict).toBe('retry_unaided');
  });

  it('only the last 3 AI turns before the answer count, not older ones or later ones', () => {
    const old = turns(
      ['ai', 'You would like to check in'],
      ['ai', 'Turn two.'],
      ['ai', 'Turn three.'],
      ['ai', 'Turn four.'],
      ['user', SAID],
      ['ai', 'You would like to check in'],
    );
    expect(decide({ turns: old }).verdict).toBe('graduate');
  });

  it('similarity exactly 0.8 is blocked; 0.6 is not', () => {
    const mistake = { ...TARGET, natural_phrase: 'check in at the desk' };
    const at08 = turns(['ai', 'check in at the'], ['user', 'check in at the desk']);
    const at06 = turns(['ai', 'check in at'], ['user', 'check in at the desk']);
    const evidence = 'check in at the desk';
    expect(decide({ mistake, turns: at08, llm: r('self_correct', 1, evidence) })).toMatchObject({ similarity: 0.8, verdict: 'retry_unaided' });
    expect(decide({ mistake, turns: at06, llm: r('self_correct', 1, evidence) })).toMatchObject({ similarity: 0.6, verdict: 'graduate' });
  });

  it('evidence that is not in a user VERBATIM turn cannot graduate', () => {
    expect(decide({ llm: r('self_correct', 1, 'I would like to check in at noon') }).verdict).toBe('unverified');
    const aiOnly = turns(['ai', 'I would like to check in'], ['user', 'yes']);
    expect(decide({ turns: aiOnly, llm: r('self_correct', 1, 'I would like to check in') }).verdict).toBe('unverified');
  });

  it('failed goes back to due_lecture; not_elicited keeps due_call and marks retrieval_missed', () => {
    expect(decide({ llm: r('failed', 2, '') }).transition).toMatchObject({ to: 'due_lecture', trigger: 'retrieval_fail' });
    const missed = decide({ llm: undefined });
    expect(missed).toMatchObject({ verdict: 'not_elicited', transition: null, tested: false });
    expect(missed.result).toEqual({ mistake_id: TARGET.mistake_id, stage: null, outcome: 'not_elicited', evidence: '' });
  });

  it('unaided_retry=true: stage-1 self_correct graduates, another stage-2 goes to due_lecture', () => {
    const retry = { ...TARGET, unaided_retry: true };
    expect(decide({ mistake: retry }).verdict).toBe('graduate');
    expect(decide({ mistake: retry, llm: r('hinted_correct', 2) }).transition).toMatchObject({ to: 'due_lecture', unaided_retry: false });
  });

  it('qualified=false or live_fallback never counts the attempt', () => {
    expect(decide({ qualified: false })).toMatchObject({ verdict: 'not_counted', transition: null });
    expect(decide({ transcriptSource: 'live_fallback' })).toMatchObject({ verdict: 'not_counted', transition: null });
  });
});

describe('graduation through the commit', () => {
  it('writes graduated, unaided_retry and due_lecture transitions with events and last_tested_*', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const a = await seedMistake(env, account.uid, { natural_phrase: 'I would like to check in' });
    const b = await seedMistake(env, account.uid, { natural_phrase: 'Could I get a window seat' });
    const c = await seedMistake(env, account.uid, { natural_phrase: 'Where is the baggage claim', unaided_retry: true });
    const call = await seedReviewableCall(env, account.uid, { retrieval_targets: [a.mistake_id, b.mistake_id, c.mistake_id] });
    const list = turns(
      ['system_nudge', 'Situation: hotel arrival.'],
      ['ai', 'Welcome. What can I do for you?'],
      ['user', 'I would like to check in'],
      ['system_nudge', 'Situation: airplane seat.'],
      ['ai', 'Think about where you want to sit, maybe near the window.'],
      ['user', 'Could I get a window seat'],
      ['system_nudge', 'Situation: arrival hall.'],
      ['ai', 'Where is the...'],
      ['user', 'Where is the baggage claim'],
    );
    const result = await commit(env, account.uid, call.call_id, {
      build: verbatim(list),
      analysis: {
        output: output({
          retrieval_results: [
            { mistake_id: a.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' },
            { mistake_id: b.mistake_id, stage: 2, outcome: 'hinted_correct', evidence: 'Could I get a window seat' },
            { mistake_id: c.mistake_id, stage: 2, outcome: 'hinted_correct', evidence: 'Where is the baggage claim' },
          ],
        }),
        cost_usd: 0,
        knownMistakes: known(a, b, c),
      },
    });
    expect(result).toMatchObject({ graduated: 1, retry_unaided: 1, back_to_lecture: 1, not_elicited: 0 });
    const ga = await mistakeOf(env, account.uid, a.mistake_id);
    expect(ga).toMatchObject({ status: 'graduated', last_tested_call_id: call.call_id });
    expect(ga.graduated_at).not.toBeNull();
    expect(ga.recent_events.at(-1)).toMatchObject({ from: 'due_call', to: 'graduated', trigger: 'retrieval_stage1_pass' });
    expect(await mistakeOf(env, account.uid, b.mistake_id)).toMatchObject({ status: 'due_call', unaided_retry: true });
    expect(await mistakeOf(env, account.uid, c.mistake_id)).toMatchObject({ status: 'due_lecture', unaided_retry: false });
    const reviewed = await readCall(env, account.uid, call.call_id);
    expect(reviewed.retrieval_missed).toBe(false);
    expect(reviewed.retrieval_results.map((item) => item.outcome)).toEqual(['self_correct', 'hinted_correct', 'hinted_correct']);
  });

  it('one of three targets elicited: the rest stay due_call and retrieval_missed=true', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const [a, b, c] = await Promise.all([
      seedMistake(env, account.uid, { natural_phrase: 'I would like to check in' }),
      seedMistake(env, account.uid, { natural_phrase: 'Could I get a window seat' }),
      seedMistake(env, account.uid, { natural_phrase: 'Where is the baggage claim' }),
    ]);
    const call = await seedReviewableCall(env, account.uid, { retrieval_targets: [a.mistake_id, b.mistake_id, c.mistake_id] });
    await commit(env, account.uid, call.call_id, {
      build: verbatim(turns(['ai', 'Hello.'], ['user', 'I would like to check in'])),
      analysis: { output: output({ retrieval_results: [{ mistake_id: a.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' }] }), cost_usd: 0, knownMistakes: known(a, b, c) },
    });
    const reviewed = await readCall(env, account.uid, call.call_id);
    expect(reviewed.retrieval_missed).toBe(true);
    expect(reviewed.retrieval_results.map((item) => item.outcome)).toEqual(['self_correct', 'not_elicited', 'not_elicited']);
    expect((await mistakeOf(env, account.uid, b.mistake_id)).status).toBe('due_call');
    expect((await mistakeOf(env, account.uid, b.mistake_id)).last_tested_at).toBeNull();
  });

  it('a self_correct for a mistake that was not a retrieval target (e.g. lecture or quiz practice) never graduates it', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const m = await seedMistake(env, account.uid, { natural_phrase: 'I would like to check in' });
    const call = await seedReviewableCall(env, account.uid, { retrieval_targets: [] });
    const result = await commit(env, account.uid, call.call_id, {
      build: verbatim(turns(['user', 'I would like to check in'])),
      analysis: { output: output({ retrieval_results: [{ mistake_id: m.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' }] }), cost_usd: 0, knownMistakes: known(m) },
    });
    expect(result).toMatchObject({ graduated: 0 });
    expect((await mistakeOf(env, account.uid, m.mistake_id)).status).toBe('due_call');
  });

  it('unaided_retry=true item answered at stage 1 in the next normal call graduates', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const m = await seedMistake(env, account.uid, { natural_phrase: 'I would like to check in', unaided_retry: true });
    const call = await seedReviewableCall(env, account.uid, { retrieval_targets: [m.mistake_id] });
    await commit(env, account.uid, call.call_id, {
      build: verbatim(turns(['ai', 'Hello there.'], ['user', 'I would like to check in'])),
      analysis: { output: output({ retrieval_results: [{ mistake_id: m.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' }] }), cost_usd: 0, knownMistakes: known(m) },
    });
    expect(await mistakeOf(env, account.uid, m.mistake_id)).toMatchObject({ status: 'graduated', unaided_retry: false });
  });
});
