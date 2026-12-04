import type { CurriculumFile, CustomTopic } from '../../../shared/types/entities.js';

/** 정적 목록과 사용자 추가 토픽을 합친 유효 목록의 과 한 건(§3.5-2). */
export interface EffectiveLesson {
  index: number;
  title_en: string;
  goal_en: string;
  key_phrases_en: string[];
  source: 'static' | 'custom';
  static_index: number | null;
  topic_id: string | null;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function cloneTopic(topic: CustomTopic, insertAfterIndex = topic.insert_after_index): CustomTopic {
  return {
    ...topic,
    key_phrases_en: [...topic.key_phrases_en],
    insert_after_index: insertAfterIndex,
  };
}

/**
 * 정적 목록에 `custom_topics`를 끼워 넣은 유효 목록을 만든다(§3.5-2, 순수 함수).
 * 정렬 `(insert_after_index ASC, added_at ASC, topic_id ASC)` 순으로 커지는 목록의
 * `clamp(insert_after_index + 1, 0, 현재 길이)` 자리에 끼운 뒤 index를 0..n-1로 다시 매긴다.
 */
export function effectiveLessons(base: CurriculumFile, topics: readonly CustomTopic[]): EffectiveLesson[] {
  const list: EffectiveLesson[] = base.map((lesson) => ({
    index: lesson.index,
    title_en: lesson.title_en,
    goal_en: lesson.goal_en,
    key_phrases_en: [...lesson.key_phrases_en],
    source: 'static',
    static_index: lesson.index,
    topic_id: null,
  }));

  const sorted = [...topics].sort(
    (a, b) =>
      a.insert_after_index - b.insert_after_index ||
      a.added_at.toMillis() - b.added_at.toMillis() ||
      compareStrings(a.topic_id, b.topic_id),
  );

  for (const topic of sorted) {
    const pos = clamp(topic.insert_after_index + 1, 0, list.length);
    list.splice(pos, 0, {
      index: pos,
      title_en: topic.title_en,
      goal_en: topic.goal_en,
      key_phrases_en: [...topic.key_phrases_en],
      source: 'custom',
      static_index: null,
      topic_id: topic.topic_id,
    });
  }

  return list.map((lesson, idx) => ({ ...lesson, index: idx }));
}

/** 유효 목록에서 `topicId`의 0-based 위치를 찾는다. 없으면 null. */
export function topicEffectiveIndex(base: CurriculumFile, topics: readonly CustomTopic[], topicId: string): number | null {
  const found = effectiveLessons(base, topics).find((lesson) => lesson.source === 'custom' && lesson.topic_id === topicId);
  return found ? found.index : null;
}

/**
 * 유효 위치 `position`에 새 토픽을 끼우기 전에 기존 토픽의 `insert_after_index`를 1씩 민다(순수 함수).
 * 불변식(모든 토픽의 `insert_after_index`가 서로 다르고 유효 위치 = `insert_after_index + 1`)을 지킨다.
 */
export function shiftForInsert(topics: readonly CustomTopic[], position: number): CustomTopic[] {
  return topics.map((topic) =>
    topic.insert_after_index + 1 >= position ? cloneTopic(topic, topic.insert_after_index + 1) : cloneTopic(topic),
  );
}

/**
 * `topicId`를 빼고 그 뒤에 있던 토픽의 `insert_after_index`를 1씩 당긴다(순수 함수).
 * 제거 뒤에도 남은 토픽들이 원래 정적 과 사이 자리에 그대로 남는다.
 */
export function shiftForRemove(topics: readonly CustomTopic[], topicId: string): CustomTopic[] {
  const target = topics.find((topic) => topic.topic_id === topicId);
  if (!target) {
    return topics.map((topic) => cloneTopic(topic));
  }
  return topics
    .filter((topic) => topic.topic_id !== topicId)
    .map((topic) =>
      topic.insert_after_index > target.insert_after_index ? cloneTopic(topic, topic.insert_after_index - 1) : cloneTopic(topic),
    );
}
