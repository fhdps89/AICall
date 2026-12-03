import { afterEach, describe, expect, it } from 'vitest';
import { isUlid } from '../../../server/lib/ulid.js';
import { isAskingForEnglish, MAX_ASKED_PHRASES_PER_CALL, MAX_NEW_MISTAKES_PER_REVIEW, splitReviewItems } from '../../../server/modules/review/askedPhrases.js';
import type { ReviewLlmItem } from '../../../server/modules/review/reviewLlm.js';
import { seedCallReadyAccount, seedMistake } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { askedOf, commit, known, mistakesOf, output, seedReviewableCall, turns, verbatim } from '../../helpers/reviewFixtures.js';

const envs: TestEnv[] = [];
afterEach(() => envs.splice(0).forEach((env) => env.dispose()));
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
  envs.push(env);
  return env;
};

const item = (type: ReviewLlmItem['type'], phrase: string, natural = 'a better phrase'): ReviewLlmItem => ({
  type,
  user_phrase: phrase,
  natural_phrase: natural,
  reason_ko: '시험',
  evidence: phrase,
});

describe('asked phrase vs korean_fallback (acceptance 6)', () => {
  it('recognizes questions asking for the English expression', () => {
    expect(isAskingForEnglish('환승을 영어로 뭐라고 해요?')).toBe(true);
    expect(isAskingForEnglish('영어로 어떻게 말해요')).toBe(true);
    expect(isAskingForEnglish('How do you say 환승?')).toBe(true);
    expect(isAskingForEnglish('그냥 취소하고 싶어요')).toBe(false);
    expect(isAskingForEnglish('I want to 취소 my booking')).toBe(false);
  });

  it('keeps korean_fallback as a mistake and moves an asking question labelled korean_fallback to asked', () => {
    const list = turns(['user', 'I want to 취소 my booking'], ['user', '환승을 영어로 뭐라고 해요?']);
    const split = splitReviewItems(
      [item('korean_fallback', 'I want to 취소 my booking'), item('korean_fallback', '환승을 영어로 뭐라고 해요', 'transfer')],
      list,
      [],
    );
    expect(split.mistakes.map((m) => m.category)).toEqual(['korean_fallback']);
    expect(split.asked).toEqual([{ korean_text: '환승을 영어로 뭐라고 해요', english_phrase: 'transfer' }]);
  });

  it('caps new mistakes at 5 in importance order and asked phrases at 5 (the 6th is dropped)', () => {
    const phrases = Array.from({ length: 6 }, (_, i) => `I go there ${i}`);
    const questions = Array.from({ length: 6 }, (_, i) => `단어${i} 영어로 뭐라고 해요`);
    const list = turns(...phrases.map((p) => ['user', p] as ['user', string]), ...questions.map((q) => ['user', q] as ['user', string]));
    const split = splitReviewItems([...phrases.map((p) => item('grammar', p)), ...questions.map((q) => item('asked', q))], list, []);
    expect(split.mistakes).toHaveLength(MAX_NEW_MISTAKES_PER_REVIEW);
    expect(split.mistakes.map((m) => m.user_phrase)).toEqual(phrases.slice(0, 5));
    expect(split.asked).toHaveLength(MAX_ASKED_PHRASES_PER_CALL);
    expect(split.dropped.over_cap).toBe(2);
  });

  it('drops items without user VERBATIM evidence, blocked answers right after a retrieval nudge, and known/dismissed phrases', () => {
    const list = turns(['system_nudge', 'Situation: hotel.'], ['ai', 'Go on.'], ['user', 'I want um'], ['user', 'I go home yesterday'], ['user', 'Me want coffee']);
    const split = splitReviewItems(
      [item('grammar', 'made up phrase'), item('blocked', 'I want um'), item('grammar', 'I go home yesterday'), item('grammar', 'Me want coffee')],
      list,
      [{ user_phrase: 'me want COFFEE' }],
    );
    expect(split.mistakes.map((m) => m.user_phrase)).toEqual(['I go home yesterday']);
    expect(split.dropped).toMatchObject({ evidence_not_found: 1, retrieval_blocked: 1, known_mistake: 1 });
  });
});

describe('asked phrases and caps through the commit', () => {
  it('stores at most 5 AskedPhrase docs with ULID ids and at most 5 new mistakes; asked phrases are not mistakes', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedReviewableCall(env, account.uid);
    const phrases = Array.from({ length: 6 }, (_, i) => `I go there ${i}`);
    const questions = Array.from({ length: 6 }, (_, i) => `단어${i} 영어로 뭐라고 해요`);
    const list = turns(...[...phrases, ...questions].map((text) => ['user', text] as ['user', string]));
    const result = await commit(env, account.uid, call.call_id, {
      build: verbatim(list),
      analysis: { output: output({ items: [...questions.map((q) => item('asked', q)), ...phrases.map((p) => item('grammar', p))] }), cost_usd: 0, knownMistakes: [] },
    });
    expect(result).toMatchObject({ new_mistakes: 5, asked_phrases: 5 });
    const asked = await askedOf(env, account.uid);
    expect(asked).toHaveLength(5);
    expect(asked.every((a) => isUlid(a.id) && a.call_id === call.call_id)).toBe(true);
    expect((await mistakesOf(env, account.uid)).every((m) => m.category !== ('asked' as never))).toBe(true);
    expect(await mistakesOf(env, account.uid)).toHaveLength(5);
  });

  it('a dismissed mistake that shows up again is not created again', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const dismissed = await seedMistake(env, account.uid, { status: 'dismissed', user_phrase: 'I go home yesterday' });
    const call = await seedReviewableCall(env, account.uid);
    await commit(env, account.uid, call.call_id, {
      build: verbatim(turns(['user', 'I go home yesterday'])),
      analysis: { output: output({ items: [item('grammar', 'I go home yesterday')] }), cost_usd: 0, knownMistakes: known(dismissed) },
    });
    expect(await mistakesOf(env, account.uid)).toHaveLength(1);
  });
});
