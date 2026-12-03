import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { effectiveLessonCount, nextLessonIndex } from '../../../server/domain/lessonPace.js';
import type { Plan, Progress } from '../../../shared/types/entities.js';

const ts = Timestamp.fromMillis(0);
const plan = (overrides: Partial<Plan> = {}): Plan => ({
  uid: 'u1',
  curriculum_id: 'us_travel',
  anchor_lesson_index: 0,
  anchor_completed_calls: 0,
  lessons_per_call: 1,
  weekly_pattern: null,
  minutes_per_day: null,
  lesson_time: null,
  custom_topics: [],
  updated_at: ts,
  ...overrides,
});
const progress = (completed_calls: number): Progress => ({
  uid: 'u1',
  curriculum_id: 'us_travel',
  completed_calls,
  completed_lesson_count: 0,
  last_normal_call_at: null,
  updated_at: ts,
});

describe('nextLessonIndex (§3.5 item 2)', () => {
  it('starts at the anchor with no calls', () => {
    expect(nextLessonIndex(plan(), progress(0), 13)).toEqual({ index: 0, completed: false });
  });

  it('advances by lessons_per_call per completed call since the anchor', () => {
    expect(nextLessonIndex(plan(), progress(3), 13)).toEqual({ index: 3, completed: false });
    expect(nextLessonIndex(plan({ lessons_per_call: 2 }), progress(3), 13)).toEqual({ index: 6, completed: false });
    expect(nextLessonIndex(plan({ lessons_per_call: 3 }), progress(4), 13)).toEqual({ index: 12, completed: false });
  });

  it('counts from the anchor, not from the start of history', () => {
    const p = plan({ anchor_lesson_index: 4, anchor_completed_calls: 6, lessons_per_call: 2 });
    expect(nextLessonIndex(p, progress(6), 13)).toEqual({ index: 4, completed: false });
    expect(nextLessonIndex(p, progress(8), 13)).toEqual({ index: 8, completed: false });
  });

  it('keeps the anchor position when completed_calls < anchor_completed_calls', () => {
    const p = plan({ anchor_lesson_index: 5, anchor_completed_calls: 10, lessons_per_call: 3 });
    for (const calls of [0, 4, 9]) {
      expect(nextLessonIndex(p, progress(calls), 13), String(calls)).toEqual({ index: 5, completed: false });
    }
  });

  it('is not retroactive: changing the anchor or pace only depends on the current plan and progress', () => {
    const before = plan({ lessons_per_call: 1 });
    const after = plan({ lessons_per_call: 3 });
    // 같은 진행(5회)이라도 새 plan 기준으로 새로 계산된다. 과거 통화 기록은 입력에 없다.
    expect(nextLessonIndex(before, progress(5), 20).index).toBe(5);
    expect(nextLessonIndex(after, progress(5), 20).index).toBe(15);
    // 기준점을 현재 위치로 옮기면 그 시점부터 다시 센다.
    const reanchored = plan({ anchor_lesson_index: 5, anchor_completed_calls: 5, lessons_per_call: 3 });
    expect(nextLessonIndex(reanchored, progress(5), 20)).toEqual({ index: 5, completed: false });
    expect(nextLessonIndex(reanchored, progress(6), 20)).toEqual({ index: 8, completed: false });
  });

  it('is deterministic and does not mutate its inputs', () => {
    const p = plan({ lessons_per_call: 2 });
    const pr = progress(3);
    const snapshot = JSON.stringify([p, pr]);
    expect(nextLessonIndex(p, pr, 13)).toEqual(nextLessonIndex(p, pr, 13));
    expect(JSON.stringify([p, pr])).toBe(snapshot);
  });

  describe('last lesson', () => {
    it('stops on the last lesson while it is still in progress (completed=false)', () => {
      // 13과, 12번 통화 뒤 raw=12 → 마지막 과(index 12)가 "다음 수업", 아직 진행 중
      expect(nextLessonIndex(plan(), progress(12), 13)).toEqual({ index: 12, completed: false });
    });

    it('reports completed=true once the last lesson has been finished and stays on it', () => {
      expect(nextLessonIndex(plan(), progress(13), 13)).toEqual({ index: 12, completed: true });
      expect(nextLessonIndex(plan(), progress(40), 13)).toEqual({ index: 12, completed: true });
    });

    it('handles lessons_per_call=3 landing on or past the last lesson', () => {
      const p = plan({ lessons_per_call: 3 });
      expect(nextLessonIndex(p, progress(3), 13)).toEqual({ index: 9, completed: false });
      expect(nextLessonIndex(p, progress(4), 13)).toEqual({ index: 12, completed: false }); // raw 12: 마지막 과 진행 중
      expect(nextLessonIndex(p, progress(5), 13)).toEqual({ index: 12, completed: true }); // raw 15 >= 13
      // 14과: raw 12 → 13이 마지막 과, raw 15 → 완료
      expect(nextLessonIndex(p, progress(4), 14)).toEqual({ index: 12, completed: false });
      expect(nextLessonIndex(p, progress(5), 14)).toEqual({ index: 13, completed: true });
    });

    it('works with a single-lesson list', () => {
      expect(nextLessonIndex(plan(), progress(0), 1)).toEqual({ index: 0, completed: false });
      expect(nextLessonIndex(plan(), progress(1), 1)).toEqual({ index: 0, completed: true });
      expect(nextLessonIndex(plan({ lessons_per_call: 3 }), progress(1), 1)).toEqual({ index: 0, completed: true });
    });

    it('treats an anchor beyond the list as completed and clamps the index', () => {
      expect(nextLessonIndex(plan({ anchor_lesson_index: 20 }), progress(0), 13)).toEqual({ index: 12, completed: true });
    });
  });

  it('throws RangeError when effectiveCount < 1 or not an integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => nextLessonIndex(plan(), progress(0), bad), String(bad)).toThrow(RangeError);
    }
  });

  it('throws RangeError on corrupt plan or progress numbers', () => {
    expect(() => nextLessonIndex(plan({ anchor_lesson_index: -1 }), progress(0), 5)).toThrow(RangeError);
    expect(() => nextLessonIndex(plan({ lessons_per_call: 4 as 3 }), progress(0), 5)).toThrow(RangeError);
    expect(() => nextLessonIndex(plan(), progress(-1), 5)).toThrow(RangeError);
  });
});

describe('effectiveLessonCount', () => {
  const topic = (id: string): Plan['custom_topics'][number] => ({
    topic_id: id,
    title_en: 't',
    goal_en: '',
    key_phrases_en: [],
    insert_after_index: 0,
    change_id: id,
    added_at: ts,
  });

  it('adds custom topics to the base lesson count', () => {
    expect(effectiveLessonCount(13, [])).toBe(13);
    expect(effectiveLessonCount(13, [topic('a'), topic('b')])).toBe(15);
    expect(effectiveLessonCount(0, [topic('a')])).toBe(1);
  });

  it('rejects an invalid base count', () => {
    expect(() => effectiveLessonCount(-1, [])).toThrow(RangeError);
    expect(() => effectiveLessonCount(1.5, [])).toThrow(RangeError);
  });

  it('lets a custom topic extend the list so a finished track is no longer completed', () => {
    const p = plan();
    expect(nextLessonIndex(p, progress(13), effectiveLessonCount(13, [])).completed).toBe(true);
    expect(nextLessonIndex(p, progress(13), effectiveLessonCount(13, [topic('a')]))).toEqual({ index: 13, completed: false });
  });
});
