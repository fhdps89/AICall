import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { evidenceInUserVerbatim, selectKnownMistakes, verifyRepeats } from '../../../server/modules/review/identity.js';
import { seedCallReadyAccount, seedMistake } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { commit, known, mistakeOf, mistakesOf, output, seedReviewableCall, turns, verbatim } from '../../helpers/reviewFixtures.js';

const envs: TestEnv[] = [];
afterEach(() => envs.splice(0).forEach((env) => env.dispose()));
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
  envs.push(env);
  return env;
};

const LIST = turns(['ai', 'I go home yesterday is what you said?'], ['user', 'Yes, I go home yesterday, sorry.']);

describe('repeat identity check (acceptance 7)', () => {
  it('accepts a known id whose evidence is in a user VERBATIM turn (case and punctuation ignored)', () => {
    const result = verifyRepeats([{ mistake_id: 'A', evidence: 'i go home YESTERDAY' }], new Set(['A']), LIST);
    expect(result.accepted).toEqual([{ mistake_id: 'A', evidence: 'i go home YESTERDAY' }]);
  });

  it('rejects unknown ids, evidence that only appears in AI turns or nowhere, and duplicates', () => {
    const result = verifyRepeats(
      [
        { mistake_id: 'B', evidence: 'I go home yesterday' },
        { mistake_id: 'A', evidence: 'is what you said' },
        { mistake_id: 'A', evidence: 'I went home' },
        { mistake_id: 'A', evidence: 'I go home yesterday' },
        { mistake_id: 'A', evidence: 'I go home yesterday' },
      ],
      new Set(['A']),
      LIST,
    );
    expect(result.rejected.map((item) => item.reason)).toEqual(['unknown_id', 'evidence_not_found', 'evidence_not_found', 'duplicate']);
    expect(result.accepted).toHaveLength(1);
  });

  it('a partial word is not evidence; an empty string is not evidence', () => {
    expect(evidenceInUserVerbatim(LIST, 'go hom')).toBe(false);
    expect(evidenceInUserVerbatim(LIST, '  ')).toBe(false);
  });

  it('known mistakes for the LLM: open, dismissed, and graduated within 30 days', () => {
    const now = new Date('2026-12-03T00:00:00Z');
    const ts = (days: number) => Timestamp.fromMillis(now.getTime() - days * 86_400_000);
    const base = { graduated_at: null } as const;
    const picked = selectKnownMistakes(
      [
        { ...base, mistake_id: 'open', status: 'due_lecture' },
        { ...base, mistake_id: 'dismissed', status: 'dismissed' },
        { mistake_id: 'recent', status: 'graduated', graduated_at: ts(29) },
        { mistake_id: 'old', status: 'graduated', graduated_at: ts(31) },
      ] as never,
      now,
    );
    expect(picked.map((m) => m.mistake_id)).toEqual(['open', 'dismissed', 'recent']);
  });
});

describe('repeats through the commit', () => {
  it('a graduated mistake that recurs in a normal call goes back to due_lecture; an interrupted one is promoted', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const grad = await seedMistake(env, account.uid, { status: 'graduated', user_phrase: 'I go home yesterday', graduated_at: Timestamp.fromDate(env.clock.now()) });
    const inter = await seedMistake(env, account.uid, { status: 'due_lecture', origin: 'interrupted', user_phrase: 'sorry' });
    const call = await seedReviewableCall(env, account.uid);
    const result = await commit(env, account.uid, call.call_id, {
      build: verbatim(LIST),
      analysis: {
        output: output({ repeated: [{ mistake_id: grad.mistake_id, evidence: 'I go home yesterday' }, { mistake_id: inter.mistake_id, evidence: 'sorry' }] }),
        cost_usd: 0,
        knownMistakes: known(grad, inter),
      },
    });
    expect(result).toMatchObject({ repeats: 2, promoted: 1, new_mistakes: 0 });
    const g = await mistakeOf(env, account.uid, grad.mistake_id);
    expect(g).toMatchObject({ status: 'due_lecture', repeat_count: 1 });
    expect(g.last_recurred_at).not.toBeNull();
    expect(g.recent_events.at(-1)).toMatchObject({ from: 'graduated', to: 'due_lecture', trigger: 'review_repeat' });
    const i = await mistakeOf(env, account.uid, inter.mistake_id);
    expect(i).toMatchObject({ origin: 'normal_call', status: 'due_lecture', repeat_count: 1 });
    expect(i.recent_events.map((e) => e.trigger)).toEqual(['review_repeat', 'review_promote']);
  });

  it('unknown ids, missing evidence, dismissed targets and unqualified calls change nothing', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const grad = await seedMistake(env, account.uid, { status: 'graduated', graduated_at: Timestamp.fromDate(env.clock.now()) });
    const gone = await seedMistake(env, account.uid, { status: 'dismissed' });
    const stranger = await seedMistake(env, 'someone-else', {});
    const call = await seedReviewableCall(env, account.uid);
    await commit(env, account.uid, call.call_id, {
      build: verbatim(LIST),
      analysis: {
        output: output({
          repeated: [
            { mistake_id: stranger.mistake_id, evidence: 'I go home yesterday' },
            { mistake_id: grad.mistake_id, evidence: 'something never said' },
            { mistake_id: gone.mistake_id, evidence: 'I go home yesterday' },
          ],
        }),
        cost_usd: 0,
        knownMistakes: known(grad, gone),
      },
    });
    expect((await mistakeOf(env, account.uid, grad.mistake_id)).status).toBe('graduated');
    expect(await mistakeOf(env, account.uid, gone.mistake_id)).toMatchObject({ status: 'dismissed', repeat_count: 0 });
    expect(await mistakesOf(env, account.uid)).toHaveLength(2);

    const short = await seedReviewableCall(env, account.uid, { duration_sec: 100 });
    await commit(env, account.uid, short.call_id, {
      build: verbatim(LIST),
      analysis: { output: output({ repeated: [{ mistake_id: grad.mistake_id, evidence: 'I go home yesterday' }] }), cost_usd: 0, knownMistakes: known(grad) },
    });
    expect(await mistakeOf(env, account.uid, grad.mistake_id)).toMatchObject({ status: 'graduated', repeat_count: 0 });
  });
});
