/**
 * Parrot graduation blocker (§3.5 Algorithm 1).
 * Pure domain logic reused directly in S3-2 review verification.
 */

export const PARROT_BLOCK_THRESHOLD = 0.8;

export const CONTRACTION_EXPANSIONS: Readonly<Record<string, string>> = {
  "i'm": 'i am',
  "i'd": 'i would',
  "i've": 'i have',
  "i'll": 'i will',
  "you're": 'you are',
  "you'd": 'you would',
  "you've": 'you have',
  "you'll": 'you will',
  "he's": 'he is',
  "he'd": 'he would',
  "he'll": 'he will',
  "she's": 'she is',
  "she'd": 'she would',
  "she'll": 'she will',
  "it's": 'it is',
  "it'd": 'it would',
  "it'll": 'it will',
  "we're": 'we are',
  "we'd": 'we would',
  "we've": 'we have',
  "we'll": 'we will',
  "they're": 'they are',
  "they'd": 'they would',
  "they've": 'they have',
  "they'll": 'they will',
  "that's": 'that is',
  "that'd": 'that would',
  "that'll": 'that will',
  "there's": 'there is',
  "here's": 'here is',
  "what's": 'what is',
  "who's": 'who is',
  "where's": 'where is',
  "when's": 'when is',
  "why's": 'why is',
  "how's": 'how is',
  "let's": 'let us',
  "don't": 'do not',
  "doesn't": 'does not',
  "didn't": 'did not',
  "can't": 'can not',
  cannot: 'can not',
  "won't": 'will not',
  "wouldn't": 'would not',
  "shouldn't": 'should not',
  "couldn't": 'could not',
  "isn't": 'is not',
  "aren't": 'are not',
  "wasn't": 'was not',
  "weren't": 'were not',
  "haven't": 'have not',
  "hasn't": 'has not',
  "hadn't": 'had not',
  "mustn't": 'must not',
  "needn't": 'need not',
  "mightn't": 'might not',
};

export const TOKEN_STANDARDIZATION_MAP: Readonly<Record<string, string>> = {
  i: 'P_SUBJ',
  you: 'P_SUBJ',
  me: 'P_SUBJ',
  my: 'P_POSS',
  your: 'P_POSS',
  mine: 'P_MINE',
  yours: 'P_MINE',
  myself: 'P_SELF',
  yourself: 'P_SELF',
  am: 'BE_PRES',
  are: 'BE_PRES',
  was: 'BE_PAST',
  were: 'BE_PAST',
};

/**
 * Expands English contractions, lowercases, strips punctuation (removing apostrophes
 * after contraction expansion), splits on whitespace, and standardizes pronouns and
 * be-verbs into canonical tokens.
 */
export function normalizeTokens(text: string): string[] {
  const lower = text.toLowerCase().replace(/[\u2018\u2019`]/g, "'");
  const expanded = lower.replace(/\b[a-z]+(?:'[a-z]+)?\b/g, (word) => {
    const replacement = CONTRACTION_EXPANSIONS[word];
    return replacement !== undefined ? replacement : word;
  });
  const withoutApostrophes = expanded.replace(/'/g, '');
  const withoutPunctuation = withoutApostrophes.replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const rawTokens = withoutPunctuation.trim().split(/\s+/);
  if (rawTokens.length === 1 && rawTokens[0] === '') {
    return [];
  }
  const result: string[] = [];
  for (const token of rawTokens) {
    if (token.length === 0) {
      continue;
    }
    const standardized = TOKEN_STANDARDIZATION_MAP[token];
    result.push(standardized !== undefined ? standardized : token);
  }
  return result;
}

/**
 * Computes multiset containment |Multiset(T_target) ∩ Multiset(T_window)| / |T_target|.
 * Returns 1.0 when |T_target| === 0. Never uses Jaccard similarity.
 */
export function containment(target: string, windowText: string): number {
  const targetTokens = normalizeTokens(target);
  if (targetTokens.length === 0) {
    return 1.0;
  }

  const windowTokens = normalizeTokens(windowText);
  const windowCounts = new Map<string, number>();
  for (const token of windowTokens) {
    windowCounts.set(token, (windowCounts.get(token) ?? 0) + 1);
  }

  let intersectionSize = 0;
  for (const token of targetTokens) {
    const remaining = windowCounts.get(token) ?? 0;
    if (remaining > 0) {
      intersectionSize += 1;
      windowCounts.set(token, remaining - 1);
    }
  }

  return intersectionSize / targetTokens.length;
}

/**
 * Returns true when similarity meets or exceeds PARROT_BLOCK_THRESHOLD (0.8).
 */
export function isParrotBlocked(similarity: number): boolean {
  return similarity >= PARROT_BLOCK_THRESHOLD;
}

export interface JudgeParrotInput {
  target: string;
  previousAiTurns: readonly string[];
  nudgeTurns: readonly string[];
}

export interface JudgeParrotResult {
  similarity: number;
  blocked: boolean;
}

/**
 * Evaluates whether a target phrase should be blocked from graduation because it was
 * parroted from the last 3 AI turns or any system_nudge turn in the session.
 */
export function judgeParrot(input: JudgeParrotInput): JudgeParrotResult {
  const recentAiTurns = input.previousAiTurns.slice(-3);
  const windowText = [...recentAiTurns, ...input.nudgeTurns].join(' ');
  const similarity = containment(input.target, windowText);
  return {
    similarity,
    blocked: isParrotBlocked(similarity),
  };
}
