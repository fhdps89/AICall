import { describe, expect, it } from 'vitest';
import {
  CONTRACTION_EXPANSIONS,
  PARROT_BLOCK_THRESHOLD,
  TOKEN_STANDARDIZATION_MAP,
  containment,
  isParrotBlocked,
  judgeParrot,
  normalizeTokens,
} from '../../../server/domain/parrot.js';

describe('server/domain/parrot', () => {
  it('exports contraction and standardization tables and threshold 0.8', () => {
    expect(PARROT_BLOCK_THRESHOLD).toBe(0.8);
    expect(CONTRACTION_EXPANSIONS["i'm"]).toBe('i am');
    expect(CONTRACTION_EXPANSIONS["can't"]).toBe('can not');
    expect(CONTRACTION_EXPANSIONS.cannot).toBe('can not');
    expect(TOKEN_STANDARDIZATION_MAP.i).toBe('P_SUBJ');
    expect(TOKEN_STANDARDIZATION_MAP.you).toBe('P_SUBJ');
    expect(TOKEN_STANDARDIZATION_MAP.me).toBe('P_SUBJ');
    expect(TOKEN_STANDARDIZATION_MAP.my).toBe('P_POSS');
    expect(TOKEN_STANDARDIZATION_MAP.your).toBe('P_POSS');
    expect(TOKEN_STANDARDIZATION_MAP.mine).toBe('P_MINE');
    expect(TOKEN_STANDARDIZATION_MAP.yours).toBe('P_MINE');
    expect(TOKEN_STANDARDIZATION_MAP.myself).toBe('P_SELF');
    expect(TOKEN_STANDARDIZATION_MAP.yourself).toBe('P_SELF');
    expect(TOKEN_STANDARDIZATION_MAP.am).toBe('BE_PRES');
    expect(TOKEN_STANDARDIZATION_MAP.are).toBe('BE_PRES');
    expect(TOKEN_STANDARDIZATION_MAP.was).toBe('BE_PAST');
    expect(TOKEN_STANDARDIZATION_MAP.were).toBe('BE_PAST');
  });

  it('normalizes contractions, punctuation, curly apostrophes, pronouns, and be-verbs', () => {
    expect(normalizeTokens("I'd like to check in!")).toEqual([
      'P_SUBJ',
      'would',
      'like',
      'to',
      'check',
      'in',
    ]);
    expect(normalizeTokens("I’m sure you're right, aren't you?")).toEqual([
      'P_SUBJ',
      'BE_PRES',
      'sure',
      'P_SUBJ',
      'BE_PRES',
      'right',
      'BE_PRES',
      'not',
      'P_SUBJ',
    ]);
    expect(normalizeTokens("Don't, can't, cannot, won't, let's, that's, it's, I've, I'll, you'd.")).toEqual([
      'do',
      'not',
      'can',
      'not',
      'can',
      'not',
      'will',
      'not',
      'let',
      'us',
      'that',
      'is',
      'it',
      'is',
      'P_SUBJ',
      'have',
      'P_SUBJ',
      'will',
      'P_SUBJ',
      'would',
    ]);
  });

  describe('§3.5 mandatory test vectors', () => {
    it('blocks vector 1: check in -> similarity 1.0 >= 0.8', () => {
      const res = judgeParrot({
        target: "I'd like to check in",
        previousAiTurns: ['Maybe you would like to check in at the front desk'],
        nudgeTurns: [],
      });
      expect(res.similarity).toBe(1.0);
      expect(res.blocked).toBe(true);
    });

    it('passes vector 2: room key -> below 0.8 (and 0.0 when no shared pronoun)', () => {
      // Note: "I" and "you" both map to P_SUBJ, so "I lost my room key" vs
      // "Can you ask the staff about a new card?" shares P_SUBJ (1/5 = 0.2 < 0.8).
      const specPair = judgeParrot({
        target: 'I lost my room key',
        previousAiTurns: ['Can you ask the staff about a new card?'],
        nudgeTurns: [],
      });
      expect(specPair.similarity).toBeCloseTo(0.2, 10);
      expect(specPair.blocked).toBe(false);

      const zeroOverlap = judgeParrot({
        target: 'I lost my room key',
        previousAiTurns: ['Please ask the staff about a new card.'],
        nudgeTurns: [],
      });
      expect(zeroOverlap.similarity).toBe(0.0);
      expect(zeroOverlap.blocked).toBe(false);
    });

    it('blocks vector 3: 4 of 5 tokens matched -> similarity 0.80', () => {
      const res = judgeParrot({
        target: 'alpha bravo charlie delta echo',
        previousAiTurns: ['alpha bravo charlie delta foxtrot'],
        nudgeTurns: [],
      });
      expect(res.similarity).toBe(0.8);
      expect(res.blocked).toBe(true);
    });

    it('passes vector 4: 3 of 5 tokens matched -> similarity 0.60', () => {
      const res = judgeParrot({
        target: 'alpha bravo charlie delta echo',
        previousAiTurns: ['alpha bravo charlie foxtrot golf'],
        nudgeTurns: [],
      });
      expect(res.similarity).toBe(0.6);
      expect(res.blocked).toBe(false);
    });
  });

  it('enforces exact 0.79 vs 0.80 threshold boundary and real token ratio near 0.79', () => {
    expect(isParrotBlocked(0.79)).toBe(false);
    expect(isParrotBlocked(0.7999)).toBe(false);
    expect(isParrotBlocked(0.8)).toBe(true);
    expect(isParrotBlocked(0.81)).toBe(true);

    // 19 matched out of 24 tokens = 0.791666... < 0.80 -> passes
    const targetTokens = Array.from({ length: 24 }, (_, i) => `w${i + 1}`);
    const windowTokens = targetTokens.slice(0, 19);
    const res = judgeParrot({
      target: targetTokens.join(' '),
      previousAiTurns: [windowTokens.join(' ')],
      nudgeTurns: [],
    });
    expect(res.similarity).toBeCloseTo(19 / 24, 10);
    expect(res.similarity).toBeLessThan(0.8);
    expect(res.blocked).toBe(false);
  });

  it('blocks answers that only swap pronouns or be-verb forms', () => {
    const res = judgeParrot({
      target: 'I am proud of myself and my bag is mine',
      previousAiTurns: ['You are proud of yourself and your bag is yours'],
      nudgeTurns: [],
    });
    expect(res.similarity).toBe(1.0);
    expect(res.blocked).toBe(true);

    const pastRes = judgeParrot({
      target: 'I was helping myself near me',
      previousAiTurns: ['You were helping yourself near you'],
      nudgeTurns: [],
    });
    expect(pastRes.similarity).toBe(1.0);
    expect(pastRes.blocked).toBe(true);
  });

  it('excludes AI turns older than the last 3 turns from the window', () => {
    const res = judgeParrot({
      target: 'order a double espresso please',
      previousAiTurns: [
        'You can say order a double espresso please.', // 4th from end -> excluded
        'Sure, take your time.',
        'What else would you like?',
        'Anything else for breakfast?',
      ],
      nudgeTurns: [],
    });
    expect(res.similarity).toBe(0.0);
    expect(res.blocked).toBe(false);
  });

  it('includes all system_nudge turns regardless of count', () => {
    const res = judgeParrot({
      target: 'ask for a late checkout',
      previousAiTurns: ['How is your stay going?'],
      nudgeTurns: [
        'Nudge turn one: talk about hotel stay',
        'Nudge turn two: mention morning plans',
        'Nudge turn three: guide politely',
        'Nudge turn four: prompt user to ask for a late checkout',
      ],
    });
    expect(res.similarity).toBe(1.0);
    expect(res.blocked).toBe(true);
  });

  it('returns 1.0 when target is empty or contains only punctuation', () => {
    expect(containment('', 'hello world')).toBe(1.0);
    expect(containment('   ... !!! ', 'hello world')).toBe(1.0);
    const judged = judgeParrot({
      target: '',
      previousAiTurns: [],
      nudgeTurns: [],
    });
    expect(judged).toEqual({ similarity: 1.0, blocked: true });
  });

  it('uses multiset intersection rather than set union or Jaccard', () => {
    // target has "go" 3 times; window has "go" once -> multiset intersection = 1, 1/3
    const repeatedTarget = containment('go go go', 'go');
    expect(repeatedTarget).toBeCloseTo(1 / 3, 10);

    // long window does not dilute containment (not Jaccard!)
    const longWindow = judgeParrot({
      target: 'check in now',
      previousAiTurns: [
        'one two three four five six seven eight nine ten check in now eleven twelve thirteen',
      ],
      nudgeTurns: [],
    });
    expect(longWindow.similarity).toBe(1.0);
    expect(longWindow.blocked).toBe(true);
  });

  it('returns 0.0 when transcript window is empty and target is non-empty', () => {
    const res = judgeParrot({
      target: 'Could I have the bill please?',
      previousAiTurns: [],
      nudgeTurns: [],
    });
    expect(res.similarity).toBe(0.0);
    expect(res.blocked).toBe(false);
  });
});
