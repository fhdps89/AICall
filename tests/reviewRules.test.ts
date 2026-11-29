import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  countUserTurns,
  shouldAdvanceLesson,
  MIN_ADVANCE_CALL_SEC,
  MIN_ADVANCE_USER_TURNS,
  keepKnownIds,
  knownPhrasesForSupplement,
  mergeMinuteTranscripts,
  resolveReviewSessionGoal,
  resolveSessionEndMs,
} from '../src/services/review/reviewRules.ts';
import { buildSaveSessionReviewPayload } from '../src/services/firebase/db.ts';
import { friendlyError } from '../src/ui/common/friendlyError.ts';

test('review ids from the model: unknown, duplicate and non-string ids are dropped', () => {
  assert.deepEqual(keepKnownIds(['a', 'zzz', 'a', 7, null, 'b'], ['a', 'b', undefined]), ['a', 'b']);
  assert.deepEqual(keepKnownIds('a', ['a']), []);
  assert.deepEqual(keepKnownIds(undefined, ['a']), []);
});

test('final transcript: every minute succeeded', () => {
  const r = mergeMinuteTranscripts(['one', '', 'three']);
  assert.deepEqual(r, { text: 'one\nthree', source: 'sttFinal', missingMinutes: [] });
});

test('final transcript: a failed minute is filled from the in-call backup of the same minute', () => {
  const r = mergeMinuteTranscripts(['one', null, 'three'], [{ minuteIndex: 1, transcript: ' two ' }, { minuteIndex: 9, transcript: 'x' }]);
  assert.equal(r.text, 'one\ntwo\nthree');
  assert.equal(r.source, 'sttPartial_fallback');
  assert.deepEqual(r.missingMinutes, []);
});

test('final transcript: a minute with no backup is reported missing, the rest is kept', () => {
  const r = mergeMinuteTranscripts(['one', null], []);
  assert.equal(r.text, 'one');
  assert.deepEqual(r.missingMinutes, [1]);
  assert.equal(mergeMinuteTranscripts([null, null]).text, '');
});

test('error text shown to the user never carries internals', () => {
  const fallback = '문제가 생겼어요. 잠시 후 다시 시도해 주세요.';
  // Firestore helper throws a JSON dump with the account email and document path
  assert.equal(friendlyError(new Error(JSON.stringify({ error: 'x', authInfo: { email: 'a@b.c' }, path: 'users/u1' }))), fallback);
  assert.equal(friendlyError(new Error('/api/lecture/generate → 500')), fallback);
  assert.equal(friendlyError(new Error('Cannot read properties of undefined')), fallback);
  assert.equal(friendlyError(undefined), fallback);
  // Sentences written for the user pass through
  assert.equal(friendlyError(new Error('오늘 사용 한도를 다 썼어요. 내일 다시 이용해 주세요.')), '오늘 사용 한도를 다 썼어요. 내일 다시 이용해 주세요.');
  assert.match(friendlyError(new Error('Failed to fetch')), /인터넷/);
  assert.match(friendlyError(new Error('Missing or insufficient permissions.')), /로그인/);
});

test('PR-03: buildSaveSessionReviewPayload writes reviewedAt, never overwrites endedAt, and strips reviewSaved', () => {
  const payload = buildSaveSessionReviewPayload(
    {
      overallEvaluation: 'Good',
      estimatedLevel: 'IH',
      mistakes: [],
      keyExpressions: [],
      usedCorrectly: [],
      repeatedMistakes: [],
      keepSyncText: '',
      generatedAt: '2026-11-29T01:00:00.000Z',
      reviewSaved: false,
    },
    undefined,
    '2026-11-29T02:00:00.000Z'
  );
  assert.equal('endedAt' in payload, false);
  assert.equal(payload.reviewedAt, '2026-11-29T02:00:00.000Z');
  assert.equal(payload.status, 'done');
  assert.equal('reviewSaved' in payload.review, false);

  const dbSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/services/firebase/db.ts'), 'utf8');
  const saveFnMatch = dbSrc.match(/export async function saveSessionReview[\s\S]*?\n\}/);
  assert.ok(saveFnMatch, 'saveSessionReview should exist in db.ts');
  assert.equal(/\bendedAt\s*:/.test(saveFnMatch[0]), false);
});

test('PR-03: resolveSessionEndMs uses endedAt, then lastChunkAt, then lastTranscriptAt, then nowMs', () => {
  const now = Date.parse('2026-11-29T10:00:00.000Z');
  assert.equal(
    resolveSessionEndMs(
      {
        endedAt: '2026-11-29T01:02:00.000Z',
        lastChunkAt: '2026-11-29T01:01:50.000Z',
        lastTranscriptAt: '2026-11-29T01:01:40.000Z',
      },
      now
    ),
    Date.parse('2026-11-29T01:02:00.000Z')
  );
  assert.equal(
    resolveSessionEndMs(
      {
        lastChunkAt: '2026-11-29T01:02:00.000Z',
        lastTranscriptAt: '2026-11-29T01:01:40.000Z',
      },
      now
    ),
    Date.parse('2026-11-29T01:02:00.000Z')
  );
  assert.equal(
    resolveSessionEndMs({ lastTranscriptAt: '2026-11-29T01:03:00.000Z' }, now),
    Date.parse('2026-11-29T01:03:00.000Z')
  );
  assert.equal(resolveSessionEndMs({}, now), now);
  assert.equal(resolveSessionEndMs(null, now), now);
});

test('PR-03: resolveReviewSessionGoal keeps session.goalId and disables advance when goal is missing', () => {
  const goals = [
    {
      id: 'opic',
      title: 'OPIc',
      type: 'opic',
      why: '',
      priority: 1,
      tutorPrompt: '',
      lessons: [{ index: 1, title: '1과' }],
      nextLessonIndex: 1,
      status: 'active' as const,
      updatedAt: '2026-11-29T00:00:00.000Z',
    },
  ];
  const unmatched = resolveReviewSessionGoal(goals, { goalId: 'travel', lessonIndex: 4 });
  assert.equal(unmatched.canAdvanceGoal, false);
  assert.equal(unmatched.goal.id, 'travel');

  const matched = resolveReviewSessionGoal(goals, { goalId: 'opic', lessonIndex: 1 });
  assert.equal(matched.canAdvanceGoal, true);
  assert.equal(matched.goal.id, 'opic');
});

test('PR-03: knownPhrasesForSupplement excludes unverified items and keeps verified or unmarked items', () => {
  const input = [
    { myPhrase: 'I go yesterday', unverified: true },
    { myPhrase: 'He have a car', unverified: false },
    { myPhrase: 'She like coffee' },
  ];
  assert.deepEqual(knownPhrasesForSupplement(input), [
    { myPhrase: 'He have a car', unverified: false },
    { myPhrase: 'She like coffee' },
  ]);
  assert.deepEqual(knownPhrasesForSupplement(undefined), []);
});

// PR-06 (PG-02): a short call keeps the same lesson.

test('shouldAdvanceLesson: 179 s and 2 turns does not advance', () => {
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 179, userTurnCount: 2 }), false);
});

test('shouldAdvanceLesson: 180 s with 0 turns advances (duration alone is enough)', () => {
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 180, userTurnCount: 0 }), true);
});

test('shouldAdvanceLesson: 60 s with 4 turns advances (turns alone are enough)', () => {
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 60, userTurnCount: 4 }), true);
});

test('shouldAdvanceLesson: sourceStt "none" never advances, however long the call was', () => {
  assert.equal(shouldAdvanceLesson({ sourceStt: 'none', callDurationSec: 900, userTurnCount: 30 }), false);
  assert.equal(shouldAdvanceLesson({ sourceStt: undefined, callDurationSec: 900, userTurnCount: 30 }), false);
});

test('shouldAdvanceLesson: boundaries are 180 s and 4 turns (inclusive), constants match', () => {
  assert.equal(MIN_ADVANCE_CALL_SEC, 180);
  assert.equal(MIN_ADVANCE_USER_TURNS, 4);
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 179, userTurnCount: 3 }), false);
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 179, userTurnCount: 4 }), true);
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 180, userTurnCount: 3 }), true);
  // every non-"none" source counts
  for (const src of ['sttFinal', 'sttPartial_fallback', 'liveTranscript_fallback']) {
    assert.equal(shouldAdvanceLesson({ sourceStt: src, callDurationSec: 200, userTurnCount: 0 }), true);
  }
});

test('shouldAdvanceLesson: unknown duration / turns (undefined, NaN) count as not met', () => {
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal' }), false);
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: Number.NaN, userTurnCount: Number.NaN }), false);
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: undefined, userTurnCount: 4 }), true);
  assert.equal(shouldAdvanceLesson({ sourceStt: 'sttFinal', callDurationSec: 180, userTurnCount: undefined }), true);
});

test('countUserTurns counts only non-empty learner turns', () => {
  assert.equal(
    countUserTurns([
      { role: 'user', text: 'hi' },
      { role: 'model', text: 'hello' },
      { role: 'user', text: '   ' },
      { role: 'user', text: 'I went there' },
    ]),
    2
  );
  assert.equal(countUserTurns(undefined), 0);
  assert.equal(countUserTurns([]), 0);
});

test('reviewPipeline wires shouldAdvanceLesson with the real call duration and learner turn count', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/services/review/reviewPipeline.ts'), 'utf8');
  assert.match(src, /export \{ shouldAdvanceLesson \} from "\.\/reviewRules"/);
  assert.match(src, /advanceEligible: shouldAdvanceLesson\(\{ sourceStt, callDurationSec, userTurnCount \}\)/);
  assert.match(src, /countUserTurns\(liveTranscript\)/);
  assert.match(src, /countUserTurns\(sess\?\.liveTranscript\)/);
});
