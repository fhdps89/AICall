import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MistakeData, SessionReviewData, SttFinalData } from '../src/services/firebase/db.ts';
import {
  persistReviewOutcome,
  type PersistReviewDeps,
  type PersistReviewInput,
} from '../src/services/review/persistReview.ts';

// PR-05: the server now returns usedCorrectly as { id, evidence }[]; the transcript of makeStt()
// ('hello world') contains the evidence, so the claim is accepted.
function usedClaims(...claims: Array<{ id: string; evidence: string }>): string[] {
  return claims as unknown as string[];
}

function makeReview(overrides: Partial<SessionReviewData> = {}): SessionReviewData {
  return {
    overallEvaluation: 'Good job',
    estimatedLevel: 'IH',
    mistakes: [
      { myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', reason: 'past tense', sourceStt: 'sttFinal' },
      { myPhrase: 'He like it', naturalPhrase: 'He likes it', reason: '3rd person s', sourceStt: 'sttFinal' },
    ],
    extraMistakes: [
      { myPhrase: 'Extra phrase', naturalPhrase: 'Better extra', reason: 'naturalness', sourceStt: 'sttFinal' },
    ],
    keyExpressions: [],
    usedCorrectly: usedClaims({ id: 'rev-1', evidence: 'hello world' }),
    repeatedMistakes: ['grad-1'],
    keepSyncText: '',
    generatedAt: '2026-11-22T01:00:00.000Z',
    ...overrides,
  };
}

function makeStt(): SttFinalData {
  return {
    transcript: 'hello world',
    sourceStt: 'sttFinal',
    createdAt: '2026-11-22T01:00:00.000Z',
    engine: 'gemini-3.5-transcribe',
    mode: 'VERBATIM',
  };
}

function makePoolMistake(id: string, status: MistakeData['status']): MistakeData {
  return {
    id,
    createdAt: '2026-11-20T01:00:00.000Z',
    source: 'call',
    myPhrase: `my-${id}`,
    naturalPhrase: `nat-${id}`,
    reason: 'reason',
    sourceStt: 'sttFinal',
    stage: 1,
    status,
  };
}

function makeBaseInput(overrides: Partial<PersistReviewInput> = {}): PersistReviewInput {
  return {
    userId: 'u1',
    sessionId: 's1',
    goalId: 'travel',
    lessonIndex: 3,
    lessonTitle: '공항에서',
    review: makeReview(),
    sttFinal: makeStt(),
    sourceStt: 'sttFinal',
    isQa: false,
    tomorrow: '2026-11-23',
    nowIso: '2026-11-22T01:00:00.000Z',
    reviewingMistakes: [makePoolMistake('rev-1', 'reviewing')],
    graduatedMistakes: [makePoolMistake('grad-1', 'graduated')],
    ...overrides,
  };
}

function makeFakeDeps(
  calls: string[],
  overrides: Partial<PersistReviewDeps> = {}
): PersistReviewDeps {
  return {
    deleteCallMistakesForSession: async () => {
      calls.push('delete');
      return 0;
    },
    saveCallMistakes: async (_uid, docs) => {
      calls.push('saveCallMistakes');
      return docs.map((_, i) => `id-${i}`);
    },
    applyCallMistakeUpdates: async () => {
      calls.push('applyCallMistakeUpdates');
      return { graduatedCount: 1, reopenedCount: 1 };
    },
    saveSessionReview: async () => {
      calls.push('saveSessionReview');
    },
    advanceGoalAfterCompletedCall: async () => {
      calls.push('advanceGoalAfterCompletedCall');
      return 'advanced';
    },
    ...overrides,
  };
}

test('A4: QA call only calls saveSessionReview and skips mistakes, graduation, and lesson advance', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls);
  const res = await persistReviewOutcome(deps, makeBaseInput({ isQa: true }));

  assert.deepEqual(calls, ['saveSessionReview']);
  assert.notEqual(res.review.lessonAdvanced, true);
  assert.equal(res.review.qaCall, true);
  assert.equal(res.review.mistakesSaved, undefined);
  assert.deepEqual(res.review.usedCorrectlyItems, []);
  assert.deepEqual(res.review.repeatedItems, []);
  assert.equal(res.mistakeDocs.length, 2);
  assert.ok(res.mistakeDocs.every((m) => m.source === 'qa'));
});

test('A5: normal call runs full sequence in order and saves primary + transcript_analysis mistakes', async () => {
  const calls: string[] = [];
  let advanceArgs: [string, string, number] | null = null;
  const deps = makeFakeDeps(calls, {
    advanceGoalAfterCompletedCall: async (uid, goalId, lessonIndex) => {
      calls.push('advanceGoalAfterCompletedCall');
      advanceArgs = [uid, goalId, lessonIndex];
      return 'advanced';
    },
  });

  const res = await persistReviewOutcome(deps, makeBaseInput({ isQa: false }));

  assert.deepEqual(calls, [
    'delete',
    'saveCallMistakes',
    'applyCallMistakeUpdates',
    'saveSessionReview',
    'advanceGoalAfterCompletedCall',
  ]);
  assert.deepEqual(advanceArgs, ['u1', 'travel', 3]);
  assert.equal(res.review.lessonAdvanced, true);
  assert.equal(res.review.mistakesSaved, true);
  assert.equal(res.review.qaCall, undefined);
  assert.equal(res.review.mistakes[0].id, 'id-0');
  assert.equal(res.review.mistakes[1].id, 'id-1');
  assert.equal(res.review.extraMistakes?.[0].id, 'id-2');
  assert.equal(res.mistakeDocs.length, 3);
  assert.equal(res.mistakeDocs[0].source, 'call');
  assert.equal(res.mistakeDocs[1].source, 'call');
  assert.equal(res.mistakeDocs[2].source, 'transcript_analysis');
  assert.equal(res.review.usedCorrectlyItems?.length, 1);
  assert.equal(res.review.repeatedItems?.length, 1);
});

test('A6: normal call marks mistakesSaved=false when saveCallMistakes throws, but still saves review and advances lesson', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls, {
    saveCallMistakes: async () => {
      calls.push('saveCallMistakes');
      throw new Error('write failed');
    },
  });

  const res = await persistReviewOutcome(deps, makeBaseInput({ isQa: false }));

  assert.equal(res.review.mistakesSaved, false);
  assert.ok(calls.includes('saveSessionReview'));
  assert.ok(calls.includes('advanceGoalAfterCompletedCall'));
});

test('A7: normal call does not throw and does not advance lesson when saveSessionReview throws', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls, {
    saveSessionReview: async () => {
      calls.push('saveSessionReview');
      throw new Error('session save failed');
    },
  });

  const res = await persistReviewOutcome(deps, makeBaseInput({ isQa: false }));

  assert.equal(res.review.reviewSaved, false);
  assert.notEqual(res.review.lessonAdvanced, true);
  assert.ok(!calls.includes('advanceGoalAfterCompletedCall'));
});

test('A8: empty normal call skips saveCallMistakes and applyCallMistakeUpdates while keeping mistakesSaved=true', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls);
  const res = await persistReviewOutcome(
    deps,
    makeBaseInput({
      isQa: false,
      review: makeReview({
        mistakes: [],
        extraMistakes: [],
        usedCorrectly: [],
        repeatedMistakes: [],
      }),
    })
  );

  assert.deepEqual(calls, [
    'delete',
    'saveSessionReview',
    'advanceGoalAfterCompletedCall',
  ]);
  assert.equal(res.review.mistakesSaved, true);
  assert.equal(res.mistakeDocs.length, 0);
});

test('A9: QA call with only unknown ids in usedCorrectly does not call applyCallMistakeUpdates or throw', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls);
  const res = await persistReviewOutcome(
    deps,
    makeBaseInput({
      isQa: true,
      review: makeReview({
        usedCorrectly: ['unknown-id'],
        repeatedMistakes: [],
      }),
    })
  );

  assert.deepEqual(calls, ['saveSessionReview']);
  assert.deepEqual(res.review.usedCorrectly, []);
  assert.deepEqual(res.review.usedCorrectlyItems, []);
});

test('PR-03: b5AppliedAt skips applyCallMistakeUpdates on rerun and marks b5AppliedAt after first apply', async () => {
  const firstCalls: string[] = [];
  let recordedB5At: string | undefined;
  const firstDeps = makeFakeDeps(firstCalls, {
    markSessionB5Applied: async (_uid, _sid, appliedAt) => {
      firstCalls.push('markSessionB5Applied');
      recordedB5At = appliedAt;
    },
  });
  await persistReviewOutcome(firstDeps, makeBaseInput({ isQa: false }));
  assert.ok(firstCalls.includes('applyCallMistakeUpdates'));
  assert.ok(firstCalls.includes('markSessionB5Applied'));
  assert.equal(recordedB5At, '2026-11-22T01:00:00.000Z');

  const rerunCalls: string[] = [];
  const rerunDeps = makeFakeDeps(rerunCalls);
  const rerunRes = await persistReviewOutcome(
    rerunDeps,
    makeBaseInput({
      isQa: false,
      session: { b5AppliedAt: '2026-11-22T01:00:00.000Z' },
    })
  );
  assert.ok(!rerunCalls.includes('applyCallMistakeUpdates'));
  assert.equal(rerunRes.review.usedCorrectlyItems?.length, 1);
  assert.equal(rerunRes.review.repeatedItems?.length, 1);
});

test('PR-03: advance failure sets lessonAdvanced=false and records advancePending=true', async () => {
  const calls: string[] = [];
  let pendingValue: boolean | undefined;
  const deps = makeFakeDeps(calls, {
    advanceGoalAfterCompletedCall: async () => {
      calls.push('advanceGoalAfterCompletedCall');
      throw new Error('goal update failed');
    },
    setSessionAdvancePending: async (_uid, _sid, pending) => {
      calls.push('setSessionAdvancePending');
      pendingValue = pending;
    },
  });

  const res = await persistReviewOutcome(deps, makeBaseInput({ isQa: false }));

  assert.equal(res.review.lessonAdvanced, false);
  assert.equal(res.advancePending, true);
  assert.equal(pendingValue, true);
  assert.ok(calls.includes('saveSessionReview'));
  assert.ok(calls.includes('advanceGoalAfterCompletedCall'));
  assert.ok(calls.includes('setSessionAdvancePending'));
});

test('PR-03: advance noop keeps lessonAdvanced=false without setting advancePending', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls, {
    advanceGoalAfterCompletedCall: async () => {
      calls.push('advanceGoalAfterCompletedCall');
      return 'noop';
    },
    setSessionAdvancePending: async () => {
      calls.push('setSessionAdvancePending');
    },
  });

  const res = await persistReviewOutcome(deps, makeBaseInput({ isQa: false }));

  assert.equal(res.review.lessonAdvanced, false);
  assert.equal(res.advancePending, undefined);
  assert.ok(!calls.includes('setSessionAdvancePending'));
});

test('PR-03: canAdvanceGoal=false skips advanceGoalAfterCompletedCall and keeps lessonAdvanced=false', async () => {
  const calls: string[] = [];
  const deps = makeFakeDeps(calls);

  const res = await persistReviewOutcome(
    deps,
    makeBaseInput({ isQa: false, canAdvanceGoal: false })
  );

  assert.equal(res.review.lessonAdvanced, false);
  assert.ok(!calls.includes('advanceGoalAfterCompletedCall'));
});

test('PR-03: unverified mistakes stay in review.mistakes but are excluded from saveCallMistakes and mistakeDocs', async () => {
  const calls: string[] = [];
  let savedDocs: MistakeData[] = [];
  const deps = makeFakeDeps(calls, {
    saveCallMistakes: async (_uid, docs) => {
      calls.push('saveCallMistakes');
      savedDocs = docs;
      return docs.map((_, i) => `verified-id-${i}`);
    },
  });

  const res = await persistReviewOutcome(
    deps,
    makeBaseInput({
      isQa: false,
      review: makeReview({
        mistakes: [
          { myPhrase: 'Hallucinated phrase', naturalPhrase: 'Natural', reason: 'r', sourceStt: 'sttFinal', unverified: true },
          { myPhrase: 'He like it', naturalPhrase: 'He likes it', reason: '3rd person s', sourceStt: 'sttFinal' },
        ],
        extraMistakes: [],
      }),
    })
  );

  assert.equal(savedDocs.length, 1);
  assert.equal(savedDocs[0].myPhrase, 'He like it');
  assert.equal(res.mistakeDocs.length, 1);
  assert.equal(res.review.mistakes.length, 2);
  assert.equal(res.review.mistakes[0].unverified, true);
  assert.equal(res.review.mistakes[0].id, undefined);
  assert.equal(res.review.mistakes[1].id, 'verified-id-0');
});

// ---- PR-05 ----

function captureApply(calls: string[], captured: { used: string[]; repeated: string[] }): Partial<PersistReviewDeps> {
  return {
    applyCallMistakeUpdates: async (_uid, used, repeated) => {
      calls.push('applyCallMistakeUpdates');
      captured.used = used;
      captured.repeated = repeated;
      return { graduatedCount: 0, reopenedCount: repeated.length };
    },
  };
}

test('PR-05: usedCorrectly evidence that is not in the transcript is excluded (QZ-03)', async () => {
  const calls: string[] = [];
  const captured = { used: [] as string[], repeated: [] as string[] };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, captureApply(calls, captured)),
    makeBaseInput({
      review: makeReview({
        usedCorrectly: usedClaims({ id: 'rev-1', evidence: 'I really love traveling abroad every summer' }),
        repeatedMistakes: [],
      }),
    })
  );
  assert.deepEqual(res.review.usedCorrectly, []);
  assert.deepEqual(res.review.usedCorrectlyItems, []);
  assert.ok(!calls.includes('applyCallMistakeUpdates'));
});

test('PR-05: usedCorrectly with matching evidence is applied and keeps its evidence in the item', async () => {
  const calls: string[] = [];
  const captured = { used: [] as string[], repeated: [] as string[] };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, captureApply(calls, captured)),
    makeBaseInput({
      sttFinal: { ...makeStt(), transcript: 'Yesterday I went to the airport early' },
      review: makeReview({
        usedCorrectly: usedClaims({ id: 'rev-1', evidence: 'I went to the airport early' }),
        repeatedMistakes: [],
      }),
    })
  );
  assert.deepEqual(captured.used, ['rev-1']);
  assert.deepEqual(res.review.usedCorrectly, ['rev-1']);
  assert.equal(res.review.usedCorrectlyItems?.[0].evidence, 'I went to the airport early');
});

test('PR-05: validationCorpus (partials + live turns) is also accepted as the place evidence is found', async () => {
  const calls: string[] = [];
  const captured = { used: [] as string[], repeated: [] as string[] };
  await persistReviewOutcome(
    makeFakeDeps(calls, captureApply(calls, captured)),
    makeBaseInput({
      validationCorpus: 'hello world\nWe talked about the weekend plans together',
      review: makeReview({
        usedCorrectly: usedClaims({ id: 'rev-1', evidence: 'talked about the weekend plans' }),
        repeatedMistakes: [],
      }),
    })
  );
  assert.deepEqual(captured.used, ['rev-1']);
});

test('PR-05: the legacy string[] usedCorrectly has no evidence, so it never promotes or graduates', async () => {
  const calls: string[] = [];
  const captured = { used: ['x'], repeated: [] as string[] };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, captureApply(calls, captured)),
    makeBaseInput({ review: makeReview({ usedCorrectly: ['rev-1'], repeatedMistakes: [] }) })
  );
  assert.deepEqual(res.review.usedCorrectly, []);
  assert.deepEqual(res.review.usedCorrectlyItems, []);
  assert.ok(!calls.includes('applyCallMistakeUpdates'));
});

test('PR-05: evidence for an id outside the reviewing pool is dropped', async () => {
  const calls: string[] = [];
  const res = await persistReviewOutcome(
    makeFakeDeps(calls),
    makeBaseInput({
      review: makeReview({ usedCorrectly: usedClaims({ id: 'not-in-pool', evidence: 'hello world' }), repeatedMistakes: [] }),
    })
  );
  assert.deepEqual(res.review.usedCorrectly, []);
  assert.ok(!calls.includes('applyCallMistakeUpdates'));
});

test('PR-05: a duplicate of a reviewing mistake is merged into the existing document as call_repeated (QZ-13)', async () => {
  const calls: string[] = [];
  const captured = { used: [] as string[], repeated: [] as string[] };
  let savedDocs: MistakeData[] = [];
  const pool: MistakeData = { ...makePoolMistake('rev-dup', 'reviewing'), myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday.' };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, {
      ...captureApply(calls, captured),
      saveCallMistakes: async (_uid, docs) => {
        calls.push('saveCallMistakes');
        savedDocs = docs;
        return docs.map((_, i) => `new-${i}`);
      },
    }),
    makeBaseInput({
      reviewingMistakes: [pool],
      graduatedMistakes: [],
      review: makeReview({
        mistakes: [
          { myPhrase: 'i go yesterday!', naturalPhrase: 'I went yesterday', reason: 'past tense', sourceStt: 'sttFinal' },
          { myPhrase: 'He like it', naturalPhrase: 'He likes it', reason: '3rd person s', sourceStt: 'sttFinal' },
        ],
        extraMistakes: [],
        usedCorrectly: [],
        repeatedMistakes: [],
      }),
    })
  );
  // only the genuinely new mistake becomes a document
  assert.equal(savedDocs.length, 1);
  assert.equal(savedDocs[0].myPhrase, 'He like it');
  assert.equal(res.mistakeDocs.length, 1);
  // the duplicate points at the existing document and is reopened through call_repeated
  assert.deepEqual(captured.repeated, ['rev-dup']);
  assert.deepEqual(res.mergedMistakeIds, ['rev-dup']);
  assert.equal(res.review.mistakes[0].id, 'rev-dup');
  assert.equal(res.review.mistakes[1].id, 'new-0');
});

test('PR-05: re-reviewing the same call does not merge into its own earlier mistake docs (they are deleted and re-created)', async () => {
  const calls: string[] = [];
  const captured = { used: [] as string[], repeated: [] as string[] };
  let savedDocs: MistakeData[] = [];
  const ownEarlier: MistakeData = { ...makePoolMistake('own-1', 'reviewing'), sessionId: 's1', myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday' };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, {
      ...captureApply(calls, captured),
      saveCallMistakes: async (_uid, docs) => {
        calls.push('saveCallMistakes');
        savedDocs = docs;
        return docs.map((_, i) => `new-${i}`);
      },
    }),
    makeBaseInput({
      reviewingMistakes: [ownEarlier],
      graduatedMistakes: [],
      review: makeReview({
        mistakes: [{ myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', reason: 'r', sourceStt: 'sttFinal' }],
        extraMistakes: [],
        usedCorrectly: [],
        repeatedMistakes: [],
      }),
    })
  );
  assert.equal(savedDocs.length, 1);
  assert.equal(res.mergedMistakeIds, undefined);
  assert.deepEqual(captured.repeated, []);
  assert.equal(res.review.mistakes[0].id, 'new-0');
});

test('PR-05: when every mistake is a duplicate no new document is saved at all', async () => {
  const calls: string[] = [];
  const captured = { used: [] as string[], repeated: [] as string[] };
  const pool: MistakeData = { ...makePoolMistake('rev-dup', 'deferred'), myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday' };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, captureApply(calls, captured)),
    makeBaseInput({
      reviewingMistakes: [pool],
      graduatedMistakes: [],
      review: makeReview({
        mistakes: [{ myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', reason: 'r', sourceStt: 'sttFinal' }],
        extraMistakes: [],
        usedCorrectly: [],
        repeatedMistakes: [],
      }),
    })
  );
  assert.ok(!calls.includes('saveCallMistakes'));
  assert.equal(res.mistakeDocs.length, 0);
  assert.deepEqual(captured.repeated, ['rev-dup']);
});

test('PR-05: a merged duplicate is not also promoted as usedCorrectly, and a rerun does not reopen it twice', async () => {
  const pool: MistakeData = { ...makePoolMistake('rev-1', 'reviewing'), myPhrase: 'hello world', naturalPhrase: 'hello, world' };
  const review = () =>
    makeReview({
      mistakes: [{ myPhrase: 'hello world', naturalPhrase: 'hello, world', reason: 'r', sourceStt: 'sttFinal' }],
      extraMistakes: [],
      usedCorrectly: usedClaims({ id: 'rev-1', evidence: 'hello world' }),
      repeatedMistakes: [],
    });
  const calls: string[] = [];
  const captured = { used: ['x'], repeated: [] as string[] };
  const first = await persistReviewOutcome(
    makeFakeDeps(calls, captureApply(calls, captured)),
    makeBaseInput({ reviewingMistakes: [pool], graduatedMistakes: [], review: review() })
  );
  assert.deepEqual(captured.used, []);
  assert.deepEqual(captured.repeated, ['rev-1']);
  // the saved summary agrees with the DB update: not shown as "used correctly"
  assert.deepEqual(first.review.usedCorrectly, []);
  assert.deepEqual(first.review.usedCorrectlyItems, []);

  const rerunCalls: string[] = [];
  const rerunCaptured = { used: [] as string[], repeated: [] as string[] };
  const rerun = await persistReviewOutcome(
    makeFakeDeps(rerunCalls, captureApply(rerunCalls, rerunCaptured)),
    makeBaseInput({
      reviewingMistakes: [pool],
      graduatedMistakes: [],
      review: review(),
      session: { b5AppliedAt: '2026-11-22T01:00:00.000Z' },
    })
  );
  assert.ok(!rerunCalls.includes('applyCallMistakeUpdates'));
  assert.ok(!rerunCalls.includes('saveCallMistakes'));
  assert.equal(rerun.review.mistakes[0].id, 'rev-1');
});

test('PR-05: QA call keeps the QA block: no merge, no apply, no save even with duplicates and evidence', async () => {
  const calls: string[] = [];
  const pool: MistakeData = { ...makePoolMistake('rev-1', 'reviewing'), myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday' };
  const res = await persistReviewOutcome(
    makeFakeDeps(calls),
    makeBaseInput({
      isQa: true,
      reviewingMistakes: [pool],
      review: makeReview({
        usedCorrectly: usedClaims({ id: 'rev-1', evidence: 'hello world' }),
        mistakes: [{ myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', reason: 'r', sourceStt: 'sttFinal' }],
      }),
    })
  );
  assert.deepEqual(calls, ['saveSessionReview']);
  assert.equal(res.mergedMistakeIds, undefined);
  assert.deepEqual(res.review.usedCorrectlyItems, []);
});

test('PR-05: a duplicate of a QA-sourced document is not merged into it', async () => {
  const calls: string[] = [];
  const pool: MistakeData = { ...makePoolMistake('qa-1', 'reviewing'), source: 'qa', myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday' };
  let saved = 0;
  await persistReviewOutcome(
    makeFakeDeps(calls, {
      saveCallMistakes: async (_u, docs) => {
        saved = docs.length;
        return docs.map((_, i) => `n-${i}`);
      },
    }),
    makeBaseInput({
      reviewingMistakes: [pool],
      graduatedMistakes: [],
      review: makeReview({
        mistakes: [{ myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', reason: 'r', sourceStt: 'sttFinal' }],
        extraMistakes: [],
        usedCorrectly: [],
        repeatedMistakes: [],
      }),
    })
  );
  assert.equal(saved, 1);
});

// PR-06 (PG-02 / PG-01)

test('PR-06: a short call (advanceEligible=false) saves the review and mistakes but does not advance, and says so', async () => {
  const calls: string[] = [];
  const res = await persistReviewOutcome(makeFakeDeps(calls), makeBaseInput({ advanceEligible: false }));
  assert.ok(!calls.includes('advanceGoalAfterCompletedCall'));
  assert.ok(calls.includes('saveSessionReview'));
  assert.ok(calls.includes('saveCallMistakes'));
  assert.equal(res.review.lessonAdvanced, false);
  assert.equal(res.review.advanceSkippedReason, 'short_call');
  assert.equal(res.advancePending, undefined);
});

test('PR-06: an eligible call advances and carries no short-call marker; default is eligible', async () => {
  const calls: string[] = [];
  const res = await persistReviewOutcome(
    makeFakeDeps(calls),
    makeBaseInput({ review: makeReview({ advanceSkippedReason: 'short_call' }) })
  );
  assert.ok(calls.includes('advanceGoalAfterCompletedCall'));
  assert.equal(res.review.lessonAdvanced, true);
  assert.equal(res.review.advanceSkippedReason, undefined);
});

test('PR-06: a QA call never gets the short-call marker (QA block unchanged)', async () => {
  const calls: string[] = [];
  const res = await persistReviewOutcome(makeFakeDeps(calls), makeBaseInput({ isQa: true, advanceEligible: false }));
  assert.deepEqual(calls, ['saveSessionReview']);
  assert.equal(res.review.advanceSkippedReason, undefined);
  assert.equal(res.review.lessonAdvanced, undefined);
});

test('PR-06: finishing the last lesson ("completed") marks lessonAdvanced and trackCompleted and saves both', async () => {
  const calls: string[] = [];
  const fields: Array<{ lessonAdvanced?: boolean; trackCompleted?: boolean }> = [];
  const res = await persistReviewOutcome(
    makeFakeDeps(calls, {
      advanceGoalAfterCompletedCall: async () => 'completed',
      updateSessionReviewFields: async (_u, _s, f) => {
        fields.push(f);
      },
    }),
    makeBaseInput()
  );
  assert.equal(res.review.lessonAdvanced, true);
  assert.equal(res.review.trackCompleted, true);
  assert.deepEqual(fields, [{ lessonAdvanced: true, trackCompleted: true }]);
});

test('PR-06: a normal advance does not set trackCompleted', async () => {
  const res = await persistReviewOutcome(makeFakeDeps([]), makeBaseInput());
  assert.equal(res.review.lessonAdvanced, true);
  assert.equal(res.review.trackCompleted, undefined);
});
