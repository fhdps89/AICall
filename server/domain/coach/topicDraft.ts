/** 핵심 표현 최소·최대 개수([제안치]). */
export const KEY_PHRASES_MIN = 1; // [제안치]
export const KEY_PHRASES_MAX = 5; // [제안치]
/** 토픽 초안 문자열 길이 상한([제안치]). */
export const TOPIC_TITLE_MAX_LEN = 80; // [제안치]
export const TOPIC_GOAL_MAX_LEN = 200; // [제안치]
export const TOPIC_PHRASE_MAX_LEN = 80; // [제안치]

const HANGUL_RE = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힯ힰ-퟿]/;

export interface TopicDraft {
  title_en: string;
  goal_en: string;
  key_phrases_en: string[];
}

export type ValidateTopicDraftResult =
  | { ok: true; draft: TopicDraft }
  | { ok: false; reason: string };

function validateEnglishText(field: string, value: unknown, maxLen: number): { ok: true; text: string } | { ok: false; reason: string } {
  if (typeof value !== 'string') {
    return { ok: false, reason: `${field} must be a string` };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: `${field} must not be empty` };
  }
  if (trimmed.length > maxLen) {
    return { ok: false, reason: `${field} exceeds max length ${maxLen}` };
  }
  if (HANGUL_RE.test(trimmed)) {
    return { ok: false, reason: `${field} must be English only (no Hangul)` };
  }
  return { ok: true, text: trimmed };
}

/**
 * `add_topic` 모델 인자에서 `title_en`·`goal_en`·`key_phrases_en` 세 필드만 뽑아 검증한다(추가 키 허용).
 * 영어 전용·비지 않음·길이 상한·표현 1~5개 규칙을 통과해야만 제안 카드를 만들 수 있다.
 */
export function validateTopicDraft(args: unknown): ValidateTopicDraftResult {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { ok: false, reason: 'args must be an object' };
  }
  const source = args as Record<string, unknown>;
  const title = validateEnglishText('title_en', source.title_en, TOPIC_TITLE_MAX_LEN);
  if (!title.ok) return title;
  const goal = validateEnglishText('goal_en', source.goal_en, TOPIC_GOAL_MAX_LEN);
  if (!goal.ok) return goal;

  if (!Array.isArray(source.key_phrases_en)) {
    return { ok: false, reason: 'key_phrases_en must be an array' };
  }
  if (source.key_phrases_en.length < KEY_PHRASES_MIN || source.key_phrases_en.length > KEY_PHRASES_MAX) {
    return { ok: false, reason: `key_phrases_en must contain ${KEY_PHRASES_MIN}..${KEY_PHRASES_MAX} items` };
  }
  const phrases: string[] = [];
  for (let i = 0; i < source.key_phrases_en.length; i += 1) {
    const phrase = validateEnglishText(`key_phrases_en[${i}]`, source.key_phrases_en[i], TOPIC_PHRASE_MAX_LEN);
    if (!phrase.ok) return phrase;
    phrases.push(phrase.text);
  }
  return { ok: true, draft: { title_en: title.text, goal_en: goal.text, key_phrases_en: phrases } };
}
