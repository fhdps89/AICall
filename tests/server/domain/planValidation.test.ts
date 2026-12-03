import { describe, expect, it } from 'vitest';
import {
  isEmptyPlanPatch,
  normalizeLessonsPerCall,
  sanitizePlanPatch,
  validateLessonsPerCall,
  validateMinutesPerDay,
} from '../../../server/domain/planValidation.js';

describe('validateMinutesPerDay', () => {
  it('accepts null and the integers 5..10', () => {
    for (const ok of [null, 5, 6, 7, 8, 9, 10]) {
      expect(validateMinutesPerDay(ok), String(ok)).toBe(true);
    }
  });

  it('rejects 4 and 11 and everything else', () => {
    for (const bad of [4, 11, 0, -5, 240, 5.5, '7', undefined, Number.NaN, Infinity, [], {}]) {
      expect(validateMinutesPerDay(bad), String(bad)).toBe(false);
    }
  });
});

describe('validateLessonsPerCall', () => {
  it('accepts 1, 2, 3', () => {
    for (const ok of [1, 2, 3]) {
      expect(validateLessonsPerCall(ok)).toBe(true);
    }
  });

  it('rejects 0 and 4 and non-integers', () => {
    for (const bad of [0, 4, -1, 1.5, '2', null, undefined, Number.NaN]) {
      expect(validateLessonsPerCall(bad), String(bad)).toBe(false);
    }
  });
});

describe('normalizeLessonsPerCall', () => {
  it('clamps integers to 1..3 and defaults the rest to 1', () => {
    expect(normalizeLessonsPerCall(0)).toBe(1);
    expect(normalizeLessonsPerCall(-4)).toBe(1);
    expect(normalizeLessonsPerCall(1)).toBe(1);
    expect(normalizeLessonsPerCall(2)).toBe(2);
    expect(normalizeLessonsPerCall(3)).toBe(3);
    expect(normalizeLessonsPerCall(4)).toBe(3);
    expect(normalizeLessonsPerCall(99)).toBe(3);
    for (const odd of [1.5, '2', null, undefined, Number.NaN]) {
      expect(normalizeLessonsPerCall(odd), String(odd)).toBe(1);
    }
  });
});

describe('sanitizePlanPatch', () => {
  const options = { lessonCount: 13 };

  it('keeps every valid field', () => {
    const patch = sanitizePlanPatch(
      { anchor_lesson_index: 4, anchor_completed_calls: 2, lessons_per_call: 2, minutes_per_day: 8, lesson_time: '07:30' },
      options,
    );
    expect(patch).toEqual({
      anchor_lesson_index: 4,
      anchor_completed_calls: 2,
      lessons_per_call: 2,
      minutes_per_day: 8,
      lesson_time: '07:30',
    });
  });

  it('keeps explicit nulls for minutes_per_day and lesson_time (clearing them is valid)', () => {
    expect(sanitizePlanPatch({ minutes_per_day: null, lesson_time: null }, options)).toEqual({
      minutes_per_day: null,
      lesson_time: null,
    });
  });

  it('drops invalid values field by field and keeps the rest', () => {
    const patch = sanitizePlanPatch(
      { anchor_lesson_index: 13, anchor_completed_calls: -1, lessons_per_call: 4, minutes_per_day: 11, lesson_time: '7:30' },
      options,
    );
    expect(patch).toEqual({});
    expect(sanitizePlanPatch({ anchor_lesson_index: 13, lessons_per_call: 3 }, options)).toEqual({ lessons_per_call: 3 });
  });

  it('bounds anchor_lesson_index to 0..lessonCount-1', () => {
    expect(sanitizePlanPatch({ anchor_lesson_index: 0 }, options)).toEqual({ anchor_lesson_index: 0 });
    expect(sanitizePlanPatch({ anchor_lesson_index: 12 }, options)).toEqual({ anchor_lesson_index: 12 });
    for (const bad of [-1, 13, 2.5, '3', null]) {
      expect(sanitizePlanPatch({ anchor_lesson_index: bad }, options), String(bad)).toEqual({});
    }
    expect(sanitizePlanPatch({ anchor_lesson_index: 0 }, { lessonCount: 0 })).toEqual({});
  });

  it('rejects out-of-range minutes and pace values', () => {
    expect(sanitizePlanPatch({ minutes_per_day: 4 }, options)).toEqual({});
    expect(sanitizePlanPatch({ minutes_per_day: 11 }, options)).toEqual({});
    expect(sanitizePlanPatch({ minutes_per_day: 5 }, options)).toEqual({ minutes_per_day: 5 });
    expect(sanitizePlanPatch({ lessons_per_call: 0 }, options)).toEqual({});
    expect(sanitizePlanPatch({ lessons_per_call: 1 }, options)).toEqual({ lessons_per_call: 1 });
  });

  it('checks lesson_time shape', () => {
    for (const ok of ['00:00', '23:59', '07:05']) {
      expect(sanitizePlanPatch({ lesson_time: ok }, options), ok).toEqual({ lesson_time: ok });
    }
    for (const bad of ['24:00', '12:60', '7:30', '0730', '', 730, undefined]) {
      expect(sanitizePlanPatch({ lesson_time: bad }, options), String(bad)).toEqual({});
    }
  });

  it('leaves weekly_pattern and unknown or legacy keys out', () => {
    const patch = sanitizePlanPatch(
      { weekly_pattern: { mon: ['x'] }, goals: { travel: { nextLessonIndex: 3 } }, deadline: '2026-12-31', status: 'done', lessons_per_call: 2 },
      options,
    );
    expect(patch).toEqual({ lessons_per_call: 2 });
    expect('weekly_pattern' in patch).toBe(false);
  });

  it('returns an empty patch for non-object input', () => {
    for (const bad of [null, undefined, 'x', 3, []]) {
      expect(sanitizePlanPatch(bad, options), String(bad)).toEqual({});
    }
  });

  it('isEmptyPlanPatch tells empty from non-empty', () => {
    expect(isEmptyPlanPatch({})).toBe(true);
    expect(isEmptyPlanPatch({ minutes_per_day: null })).toBe(false);
    expect(isEmptyPlanPatch(sanitizePlanPatch({ lessons_per_call: 9 }, options))).toBe(true);
  });
});
