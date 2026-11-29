import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeLessonsPerCall } from "../src/data/planValidation.ts";
import {
  lastLessonIndex,
  paceTarget,
  nextIndexAfterCompletedCall,
  goalAdvanceAfterCompletedCall,
  isTrackComplete,
  firstLessonIndex,
} from "../src/data/lessonPace.ts";

test("1. normalizeLessonsPerCall clamps integers 1..3 and defaults non-integers/missing to 1", () => {
  assert.equal(normalizeLessonsPerCall(2), 2);
  assert.equal(normalizeLessonsPerCall(3), 3);
  assert.equal(normalizeLessonsPerCall(4), 3);
  assert.equal(normalizeLessonsPerCall(0), 1);
  assert.equal(normalizeLessonsPerCall(-2), 1);

  for (const bad of [1.5, "2", null, undefined, Number.NaN]) {
    assert.equal(normalizeLessonsPerCall(bad), 1);
  }
});

test("2. paceTarget and nextIndexAfterCompletedCall handle pace, last-lesson guard, and backward guard", () => {
  const last = 14;

  // pace 1: matches existing behavior
  assert.equal(
    nextIndexAfterCompletedCall({
      completedLessonIndex: 6,
      currentNext: 6,
      lessonsPerCall: 1,
      lastLesson: last,
    }),
    7
  );

  // pace 2 & 3
  assert.equal(
    nextIndexAfterCompletedCall({
      completedLessonIndex: 6,
      currentNext: 6,
      lessonsPerCall: 2,
      lastLesson: last,
    }),
    8
  );
  assert.equal(
    nextIndexAfterCompletedCall({
      completedLessonIndex: 6,
      currentNext: 6,
      lessonsPerCall: 3,
      lastLesson: last,
    }),
    9
  );

  // last lesson protection (never skips 14)
  assert.equal(paceTarget(13, 2, last), 14);
  assert.equal(paceTarget(12, 3, last), 14);

  // after last lesson: advances by 1
  assert.equal(paceTarget(14, 2, last), 15);
  assert.equal(paceTarget(15, 2, last), 16);

  // currentNext >= target -> null
  assert.equal(
    nextIndexAfterCompletedCall({
      completedLessonIndex: 6,
      currentNext: 8,
      lessonsPerCall: 2,
      lastLesson: last,
    }),
    null
  );
  assert.equal(
    nextIndexAfterCompletedCall({
      completedLessonIndex: 3,
      currentNext: 7,
      lessonsPerCall: 2,
      lastLesson: last,
    }),
    null
  );

  // lastLesson null -> +1 regardless of pace
  assert.equal(paceTarget(6, 2, null), 7);

  // out-of-range / invalid pace normalized
  assert.equal(paceTarget(6, 99, last), 9);
  assert.equal(paceTarget(6, "abc", last), 7);
});

test("3. lastLessonIndex handles empty/undefined, 14-item list, and shuffled indices", () => {
  assert.equal(lastLessonIndex([]), null);
  assert.equal(lastLessonIndex(undefined), null);
  assert.equal(
    lastLessonIndex(Array.from({ length: 14 }, (_, i) => ({ index: i + 1 }))),
    14
  );
  assert.equal(lastLessonIndex([{ index: 5 }, { index: 14 }, { index: 2 }]), 14);
});

// PR-06 (PG-01): finishing the last lesson marks the track done instead of storing last+1.

const lessons14 = Array.from({ length: 14 }, (_, i) => ({ index: i + 1 }));

test("4. completing the last lesson becomes done (nextLessonIndex stays on the last lesson, never 15)", () => {
  assert.deepEqual(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 14, currentNext: 14, lessonsPerCall: 1, lastLesson: 14 }),
    { nextLessonIndex: 14, completed: true }
  );
  // pace 3 does not change that
  assert.deepEqual(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 14, currentNext: 14, lessonsPerCall: 3, lastLesson: 14 }),
    { nextLessonIndex: 14, completed: true }
  );
  // an already-stored index past the last lesson (old data) is kept, not lowered
  assert.deepEqual(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 14, currentNext: 15, lessonsPerCall: 1, lastLesson: 14 }),
    { nextLessonIndex: 15, completed: true }
  );
});

test("5. below the last lesson the pace rules and the no-backward guard are unchanged", () => {
  assert.deepEqual(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 6, currentNext: 6, lessonsPerCall: 2, lastLesson: 14 }),
    { nextLessonIndex: 8, completed: false }
  );
  // pace 3 at 12: capped at the last lesson, which is still played; not completed yet
  assert.deepEqual(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 12, currentNext: 12, lessonsPerCall: 3, lastLesson: 14 }),
    { nextLessonIndex: 14, completed: false }
  );
  // reviewing an older call never moves progress back
  assert.equal(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 3, currentNext: 7, lessonsPerCall: 2, lastLesson: 14 }),
    null
  );
  // lastLesson unknown: old behaviour (+1), never "completed"
  assert.deepEqual(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 6, currentNext: 6, lessonsPerCall: 1, lastLesson: null }),
    { nextLessonIndex: 7, completed: false }
  );
});

test("6. a goal that is already done is never advanced or re-completed by an old review", () => {
  assert.equal(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 14, currentNext: 14, lessonsPerCall: 1, lastLesson: 14, status: "done" }),
    null
  );
  assert.equal(
    goalAdvanceAfterCompletedCall({ completedLessonIndex: 5, currentNext: 14, lessonsPerCall: 1, lastLesson: 14, status: "done" }),
    null
  );
});

test("7. isTrackComplete: done status, or an old stored index past the last lesson; never an active mid-track goal", () => {
  assert.equal(isTrackComplete({ status: "done", nextLessonIndex: 14, lessons: lessons14 }), true);
  assert.equal(isTrackComplete({ status: "active", nextLessonIndex: 15, lessons: lessons14 }), true);
  assert.equal(isTrackComplete({ status: "active", nextLessonIndex: 14, lessons: lessons14 }), false);
  assert.equal(isTrackComplete({ status: "active", nextLessonIndex: 1, lessons: lessons14 }), false);
  assert.equal(isTrackComplete({ status: "paused", nextLessonIndex: 3, lessons: lessons14 }), false);
  // no lesson list: cannot tell, so not complete
  assert.equal(isTrackComplete({ status: "active", nextLessonIndex: 99, lessons: [] }), false);
});

test("8. firstLessonIndex returns the lowest index (restart target)", () => {
  assert.equal(firstLessonIndex(lessons14), 1);
  assert.equal(firstLessonIndex([{ index: 5 }, { index: 2 }, { index: 9 }]), 2);
  assert.equal(firstLessonIndex([]), null);
  assert.equal(firstLessonIndex(undefined), null);
});
