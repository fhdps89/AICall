import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import {
  effectiveLessons,
  shiftForInsert,
  shiftForRemove,
  topicEffectiveIndex,
} from '../../../server/domain/coach/effectiveLessons.js';
import {
  KEY_PHRASES_MAX,
  KEY_PHRASES_MIN,
  TOPIC_GOAL_MAX_LEN,
  TOPIC_PHRASE_MAX_LEN,
  TOPIC_TITLE_MAX_LEN,
  validateTopicDraft,
} from '../../../server/domain/coach/topicDraft.js';
import { nextEffectiveLesson } from '../../../server/domain/lessonPace.js';
import type { CurriculumFile, CustomTopic, Plan, Progress } from '../../../shared/types/entities.js';

const baseOf = (count: number): CurriculumFile =>
  Array.from({ length: count }, (_, index) => ({
    index,
    title_en: `Static ${index + 1}`,
    goal_en: '',
    key_phrases_en: [],
  }));

const topic = (
  topic_id: string,
  insert_after_index: number,
  addedMs = 1000,
  title_en = `Topic ${topic_id}`,
): CustomTopic => ({
  topic_id,
  title_en,
  goal_en: `Goal for ${title_en}`,
  key_phrases_en: [`Phrase for ${title_en}`],
  insert_after_index,
  change_id: `C_${topic_id}`,
  added_at: Timestamp.fromMillis(addedMs),
});

const makePlan = (custom_topics: CustomTopic[], over: Partial<Plan> = {}): Plan => ({
  uid: 'u1',
  curriculum_id: 'us_travel',
  anchor_lesson_index: 0,
  anchor_completed_calls: 0,
  lessons_per_call: 1,
  weekly_pattern: null,
  minutes_per_day: null,
  lesson_time: null,
  custom_topics,
  updated_at: Timestamp.fromMillis(0),
  ...over,
});

const makeProgress = (completed_calls: number): Progress => ({
  uid: 'u1',
  curriculum_id: 'us_travel',
  completed_calls,
  completed_lesson_count: 0,
  last_normal_call_at: null,
  updated_at: Timestamp.fromMillis(0),
});

describe('effectiveLessons (acceptance 5)', () => {
  it('is deterministic and does not mutate base or topics', () => {
    const base = baseOf(4);
    const topics = [topic('T2', 2, 200), topic('T1', -1, 100)];
    const baseSnapshot = JSON.stringify(base);
    const topicsSnapshot = JSON.stringify(topics);

    const first = effectiveLessons(base, topics);
    const second = effectiveLessons(base, topics);
    expect(first).toEqual(second);
    expect(JSON.stringify(base)).toBe(baseSnapshot);
    expect(JSON.stringify(topics)).toBe(topicsSnapshot);
  });

  it('handles 0, 1, 2, 3 custom topics with continuous 0..n-1 indexing', () => {
    const base = baseOf(5);
    expect(effectiveLessons(base, []).map((l) => [l.index, l.source, l.static_index, l.topic_id])).toEqual([
      [0, 'static', 0, null],
      [1, 'static', 1, null],
      [2, 'static', 2, null],
      [3, 'static', 3, null],
      [4, 'static', 4, null],
    ]);

    const one = effectiveLessons(base, [topic('A', 1)]);
    expect(one.map((l) => [l.index, l.source, l.static_index, l.topic_id])).toEqual([
      [0, 'static', 0, null],
      [1, 'static', 1, null],
      [2, 'custom', null, 'A'],
      [3, 'static', 2, null],
      [4, 'static', 3, null],
      [5, 'static', 4, null],
    ]);

    const two = effectiveLessons(base, [topic('A', 0), topic('B', 3)]);
    expect(two.map((l) => l.title_en)).toEqual(['Static 1', 'Topic A', 'Static 2', 'Static 3', 'Topic B', 'Static 4', 'Static 5']);

    const three = effectiveLessons(base, [topic('A', -1), topic('B', 2), topic('C', 6)]);
    expect(three.map((l) => l.title_en)).toEqual(['Topic A', 'Static 1', 'Static 2', 'Topic B', 'Static 3', 'Static 4', 'Static 5', 'Topic C']);
  });

  it('inserts at front (-1), end (len - 1), and clamps out-of-range insert_after_index', () => {
    const base = baseOf(3);
    expect(effectiveLessons(base, [topic('FRONT', -1)]).map((l) => l.title_en)).toEqual([
      'Topic FRONT',
      'Static 1',
      'Static 2',
      'Static 3',
    ]);
    expect(effectiveLessons(base, [topic('END', 2)]).map((l) => l.title_en)).toEqual([
      'Static 1',
      'Static 2',
      'Static 3',
      'Topic END',
    ]);
    expect(effectiveLessons(base, [topic('LOW', -5), topic('HIGH', 99)]).map((l) => l.title_en)).toEqual([
      'Topic LOW',
      'Static 1',
      'Static 2',
      'Static 3',
      'Topic HIGH',
    ]);
  });

  it('sorts ties by (insert_after_index ASC, added_at ASC, topic_id ASC)', () => {
    const base = baseOf(3);
    // 같은 insert_after_index(0)면 added_at이 빠른 B가 먼저 pos=1에 들어가고, 다음 A가 pos=1에 끼어들어 B를 2로 민다.
    const tLateIdA = topic('01A', 0, 200, 'Late-A');
    const tEarlyIdB = topic('01B', 0, 100, 'Early-B');
    const res1 = effectiveLessons(base, [tLateIdA, tEarlyIdB]);
    expect(res1.map((l) => l.title_en)).toEqual(['Static 1', 'Late-A', 'Early-B', 'Static 2', 'Static 3']);

    // added_at까지 같으면 topic_id 오름차순(01A가 먼저 들어가고 01B가 pos=1에 끼어든다).
    const sameTimeA = topic('01A', 0, 100, 'ID-A');
    const sameTimeB = topic('01B', 0, 100, 'ID-B');
    const res2 = effectiveLessons(base, [sameTimeB, sameTimeA]);
    expect(res2.map((l) => l.title_en)).toEqual(['Static 1', 'ID-B', 'ID-A', 'Static 2', 'Static 3']);
  });

  it('maintains shiftForInsert and shiftForRemove invariants without mutating inputs', () => {
    const base = baseOf(5);
    // T1을 index 3(Static 3 뒤)에 넣은 뒤, T2를 맨 앞(position=0)에, T3을 index 1에 추가해도 T1은 Static 3·Static 4 사이 자리를 지킨다.
    const t1 = topic('T1', 2, 100);
    const snapBefore = JSON.stringify([t1]);

    const afterInsertFront = [...shiftForInsert([t1], 0), topic('T2', -1, 200)];
    expect(JSON.stringify([t1])).toBe(snapBefore);
    // T1의 insert_after_index가 3으로 밀려 유효 위치 4(= 3 + 1) 유지
    expect(afterInsertFront.find((t) => t.topic_id === 'T1')?.insert_after_index).toBe(3);
    expect(effectiveLessons(base, afterInsertFront).map((l) => l.title_en)).toEqual([
      'Topic T2',
      'Static 1',
      'Static 2',
      'Static 3',
      'Topic T1',
      'Static 4',
      'Static 5',
    ]);

    // index 1에 T3 추가
    const withThree = [...shiftForInsert(afterInsertFront, 1), topic('T3', 0, 300)];
    expect(effectiveLessons(base, withThree).map((l) => l.title_en)).toEqual([
      'Topic T2',
      'Topic T3',
      'Static 1',
      'Static 2',
      'Static 3',
      'Topic T1',
      'Static 4',
      'Static 5',
    ]);
    // 불변식: 저장된 모든 토픽은 서로 다른 insert_after_index를 갖고, 유효 위치 === insert_after_index + 1
    const indices = withThree.map((t) => t.insert_after_index);
    expect(new Set(indices).size).toBe(withThree.length);
    for (const t of withThree) {
      expect(topicEffectiveIndex(base, withThree, t.topic_id)).toBe(t.insert_after_index + 1);
    }

    // T2를 빼면 T3은 index 0, T1은 Static 3·Static 4 사이에 그대로 남는다.
    const afterRemoveT2 = shiftForRemove(withThree, 'T2');
    expect(effectiveLessons(base, afterRemoveT2).map((l) => l.title_en)).toEqual([
      'Topic T3',
      'Static 1',
      'Static 2',
      'Static 3',
      'Topic T1',
      'Static 4',
      'Static 5',
    ]);
    for (const t of afterRemoveT2) {
      expect(topicEffectiveIndex(base, afterRemoveT2, t.topic_id)).toBe(t.insert_after_index + 1);
    }
    expect(topicEffectiveIndex(base, afterRemoveT2, 'MISSING')).toBeNull();
  });
});

describe('nextEffectiveLesson', () => {
  it('computes index, completed, raw, lessons and lesson over effective list', () => {
    const base = baseOf(3);
    const p = makePlan([topic('T1', 0, 100)]);
    const eff0 = nextEffectiveLesson(p, makeProgress(0), base);
    expect(eff0).toMatchObject({ index: 0, completed: false, raw: 0 });
    expect(eff0.lesson.title_en).toBe('Static 1');

    const eff1 = nextEffectiveLesson(p, makeProgress(1), base);
    expect(eff1).toMatchObject({ index: 1, completed: false, raw: 1 });
    expect(eff1.lesson).toMatchObject({ source: 'custom', topic_id: 'T1', title_en: 'Topic T1' });

    const effDone = nextEffectiveLesson(p, makeProgress(4), base);
    expect(effDone).toMatchObject({ index: 3, completed: true, raw: 4 });
    expect(effDone.lessons).toHaveLength(4);
  });

  it('throws RangeError when base curriculum is empty', () => {
    expect(() => nextEffectiveLesson(makePlan([]), makeProgress(0), [])).toThrow(RangeError);
    expect(() => nextEffectiveLesson(makePlan([topic('T1', -1)]), makeProgress(0), [])).toThrow(RangeError);
  });
});

describe('validateTopicDraft', () => {
  it('accepts valid English drafts with extra keys and trims fields', () => {
    const res = validateTopicDraft({
      intent: 'add_topic',
      title_en: '  Restaurant reservations  ',
      goal_en: '  Book a table and handle seating requests  ',
      key_phrases_en: ['  I would like to book a table for two.  ', 'Do you have a patio seat?'],
    });
    expect(res).toEqual({
      ok: true,
      draft: {
        title_en: 'Restaurant reservations',
        goal_en: 'Book a table and handle seating requests',
        key_phrases_en: ['I would like to book a table for two.', 'Do you have a patio seat?'],
      },
    });
  });

  it('rejects missing/empty, over-limit, wrong phrase count, and Hangul fields', () => {
    const valid = {
      title_en: 'Restaurant reservations',
      goal_en: 'Book a table politely',
      key_phrases_en: ['I would like to reserve a table.'],
    };
    expect(validateTopicDraft(null).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, title_en: '   ' }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, goal_en: '' }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, title_en: 'a'.repeat(TOPIC_TITLE_MAX_LEN + 1) }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, goal_en: 'a'.repeat(TOPIC_GOAL_MAX_LEN + 1) }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, key_phrases_en: [] }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, key_phrases_en: Array.from({ length: KEY_PHRASES_MAX + 1 }, (_, i) => `P${i}`) }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, key_phrases_en: ['   '] }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, key_phrases_en: ['a'.repeat(TOPIC_PHRASE_MAX_LEN + 1)] }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, title_en: '레스토랑 예약' }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, goal_en: '예약하기' }).ok).toBe(false);
    expect(validateTopicDraft({ ...valid, key_phrases_en: ['예약할게요'] }).ok).toBe(false);
    expect(KEY_PHRASES_MIN).toBe(1);
    expect(KEY_PHRASES_MAX).toBe(5);
  });
});
