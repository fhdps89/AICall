import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMistakeOutcome,
  addDaysYmd,
  mistakeDedupeKey,
  normalizeStage,
  type MistakeEvent,
} from '../src/services/mistakes/mistakeTransition.ts';
import { kstDateStr } from '../src/services/usage/learningLog.ts';

const TODAY = '2026-11-29';
const NOW = '2026-11-29T01:00:00.000Z';
const STAGES = [1, 3, 7, 14] as const;
const NEXT: Record<number, number> = { 1: 3, 3: 7, 7: 14 };

function run(event: MistakeEvent, m: { stage?: number; status?: string; reopenCount?: number; nextReviewAt?: string }) {
  return applyMistakeOutcome(m, event, TODAY, NOW);
}

test('quiz_pass: 1→3→7→14 and graduates only from stage 14', () => {
  for (const stage of [1, 3, 7] as const) {
    const out = run('quiz_pass', { stage, status: 'reviewing' });
    assert.equal(out.stage, NEXT[stage]);
    assert.equal(out.status, 'reviewing');
    assert.equal(out.nextReviewAt, addDaysYmd(TODAY, NEXT[stage]));
    assert.equal(out.patch.nextReviewDate, out.nextReviewAt);
    assert.equal(out.patch.graduatedAt, undefined);
  }
  const last = run('quiz_pass', { stage: 14, status: 'reviewing', nextReviewAt: '2026-11-29' });
  assert.equal(last.status, 'graduated');
  assert.equal(last.stage, 14);
  assert.equal(last.patch.graduatedReason, 'quiz_passed');
  assert.equal(last.patch.graduatedAt, NOW);
});

test('quiz_pass at stage 1 never graduates immediately (any status that can be quizzed)', () => {
  for (const status of ['reviewing', 'deferred', undefined]) {
    const out = run('quiz_pass', { stage: 1, status });
    assert.notEqual(out.status, 'graduated');
    assert.equal(out.stage, 3);
    assert.equal(out.patch.graduatedAt, undefined);
  }
});

test('quiz_fail: back to stage 1, reviewing, tomorrow, lastFailedAt for every stage and status', () => {
  for (const stage of STAGES) {
    for (const status of ['reviewing', 'deferred']) {
      const out = run('quiz_fail', { stage, status });
      assert.equal(out.stage, 1);
      assert.equal(out.status, 'reviewing');
      assert.equal(out.nextReviewAt, '2026-11-30');
      assert.equal(out.patch.lastFailedAt, TODAY);
    }
  }
});

test('lesson_complete: 1→3→7→14, stage 14 becomes deferred (not graduated)', () => {
  for (const stage of [1, 3, 7] as const) {
    const out = run('lesson_complete', { stage, status: 'reviewing' });
    assert.equal(out.stage, NEXT[stage]);
    assert.equal(out.status, 'reviewing');
    assert.equal(out.nextReviewAt, addDaysYmd(TODAY, NEXT[stage]));
    assert.equal(out.patch.lastLessonAdvanceAt, NOW);
  }
  const last = run('lesson_complete', { stage: 14, status: 'reviewing' });
  assert.equal(last.stage, 14);
  assert.equal(last.status, 'deferred');
  assert.equal(last.nextReviewAt, TODAY);
});

test('call_used_correctly: one step up, graduates only from stage 14', () => {
  for (const stage of [1, 3, 7] as const) {
    const out = run('call_used_correctly', { stage, status: 'reviewing' });
    assert.equal(out.stage, NEXT[stage]);
    assert.equal(out.status, 'reviewing');
    assert.equal(out.patch.graduatedAt, undefined);
  }
  const last = run('call_used_correctly', { stage: 14, status: 'deferred' });
  assert.equal(last.status, 'graduated');
  assert.equal(last.patch.graduatedReason, 'call_used_correctly');
});

test('call_repeated: stage 1, tomorrow, reopenCount + 1; also reopens a graduated mistake', () => {
  for (const stage of STAGES) {
    const out = run('call_repeated', { stage, status: 'reviewing', reopenCount: 2 });
    assert.equal(out.stage, 1);
    assert.equal(out.status, 'reviewing');
    assert.equal(out.nextReviewAt, '2026-11-30');
    assert.equal(out.patch.reopenCount, 3);
    assert.equal(out.patch.reopenedAt, NOW);
  }
  const reopened = run('call_repeated', { stage: 14, status: 'graduated' });
  assert.equal(reopened.status, 'reviewing');
  assert.equal(reopened.stage, 1);
  assert.equal(reopened.patch.reopenCount, 1);
});

test('graduated mistakes only react to call_repeated; on_hold never changes', () => {
  for (const event of ['quiz_pass', 'quiz_fail', 'lesson_complete', 'call_used_correctly'] as const) {
    const out = run(event, { stage: 7, status: 'graduated' });
    assert.equal(out.changed, false);
    assert.deepEqual(out.patch, {});
    assert.equal(out.status, 'graduated');
  }
  for (const event of ['quiz_pass', 'quiz_fail', 'lesson_complete', 'call_used_correctly', 'call_repeated'] as const) {
    const out = run(event, { stage: 3, status: 'on_hold' });
    assert.equal(out.changed, false);
    assert.deepEqual(out.patch, {});
  }
});

test('full table: 5 events × stages 1,3,7,14 and unknown values never throw and never graduate before stage 14', () => {
  const events: MistakeEvent[] = ['quiz_pass', 'quiz_fail', 'lesson_complete', 'call_used_correctly', 'call_repeated'];
  for (const event of events) {
    for (const stage of [1, 3, 7, 14, 0, -5, 2, 5, 10, 99, NaN, undefined, '7' as unknown as number]) {
      const out = run(event, { stage, status: 'reviewing' });
      const snapped = normalizeStage(stage);
      assert.ok([1, 3, 7, 14].includes(out.stage));
      assert.ok(out.changed);
      if (out.status === 'graduated') {
        assert.equal(snapped, 14, `${event} graduated from non-final stage ${String(stage)}`);
        assert.ok(event === 'quiz_pass' || event === 'call_used_correctly');
      }
    }
  }
});

test('normalizeStage snaps unknown values to the nearest stage, ties go lower', () => {
  assert.equal(normalizeStage(undefined), 1);
  assert.equal(normalizeStage(null), 1);
  assert.equal(normalizeStage(Number.NaN), 1);
  assert.equal(normalizeStage('abc'), 1);
  assert.equal(normalizeStage(0), 1);
  assert.equal(normalizeStage(-3), 1);
  assert.equal(normalizeStage(2), 1); // tie 1/3 → lower
  assert.equal(normalizeStage(4), 3);
  assert.equal(normalizeStage(5), 3); // tie 3/7 → lower
  assert.equal(normalizeStage(6), 7);
  assert.equal(normalizeStage(10), 7);
  assert.equal(normalizeStage(11), 14);
  assert.equal(normalizeStage(30), 14);
  assert.equal(normalizeStage('7'), 7);
  for (const s of STAGES) assert.equal(normalizeStage(s), s);
});

test('an unknown stage is promoted from its snapped stage, never skipped ahead', () => {
  assert.equal(run('quiz_pass', { stage: 5, status: 'reviewing' }).stage, 7); // snaps to 3 → 7
  assert.equal(run('lesson_complete', { stage: 99, status: 'reviewing' }).status, 'deferred'); // snaps to 14
  assert.equal(run('quiz_pass', { stage: undefined, status: 'reviewing' }).stage, 3);
  assert.equal(run('quiz_pass', { stage: 2, status: 'reviewing' }).status, 'reviewing');
});

test('missing or unknown status is treated as reviewing', () => {
  assert.equal(run('quiz_pass', { stage: 3 }).stage, 7);
  assert.equal(run('quiz_pass', { stage: 3, status: 'weird' }).stage, 7);
  assert.equal(run('call_repeated', { stage: 3, reopenCount: undefined }).patch.reopenCount, 1);
});

test('dates: calendar arithmetic across month, year and leap-day boundaries', () => {
  assert.equal(addDaysYmd('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysYmd('2026-11-29', 3), '2026-12-02');
  assert.equal(addDaysYmd('2027-02-28', 1), '2027-03-01');
  assert.equal(addDaysYmd('2028-02-28', 1), '2028-02-29');
  assert.equal(addDaysYmd('2026-11-29', 14), '2026-12-13');
});

test('dates: KST day boundary — 15:30 UTC is already the next KST day', () => {
  const lateUtc = Date.parse('2026-11-29T15:30:00.000Z');
  const kstToday = kstDateStr(lateUtc);
  assert.equal(kstToday, '2026-11-30');
  const fail = applyMistakeOutcome({ stage: 7, status: 'reviewing' }, 'quiz_fail', kstToday, NOW);
  assert.equal(fail.nextReviewAt, '2026-12-01');
  assert.equal(fail.patch.lastFailedAt, '2026-11-30');
  const pass = applyMistakeOutcome({ stage: 1, status: 'reviewing' }, 'quiz_pass', kstToday, NOW);
  assert.equal(pass.nextReviewAt, '2026-12-03');
  const earlyUtc = Date.parse('2026-11-29T14:59:00.000Z');
  assert.equal(kstDateStr(earlyUtc), '2026-11-29');
});

test('the transition is pure: input is not mutated and the same input gives the same patch', () => {
  const input = Object.freeze({ stage: 3, status: 'reviewing', reopenCount: 1 });
  const a = applyMistakeOutcome(input, 'call_repeated', TODAY, NOW);
  const b = applyMistakeOutcome(input, 'call_repeated', TODAY, NOW);
  assert.deepEqual(a, b);
  assert.equal(input.stage, 3);
});

test('mistakeDedupeKey ignores case, punctuation and spacing; empty sides give no key', () => {
  const a = mistakeDedupeKey({ myPhrase: 'I go  to school.', naturalPhrase: 'I went to school.' });
  const b = mistakeDedupeKey({ myPhrase: 'i go to school', naturalPhrase: 'I went to school!' });
  assert.equal(a, b);
  assert.notEqual(a, mistakeDedupeKey({ myPhrase: 'I go to school', naturalPhrase: 'I attended school' }));
  assert.equal(mistakeDedupeKey({ myPhrase: '', naturalPhrase: 'x' }), '');
  assert.equal(mistakeDedupeKey({ myPhrase: 'x' }), '');
});
