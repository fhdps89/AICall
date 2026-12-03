import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuiltInstruction } from '../../adapters/liveEngine.js';
import type { Llm } from '../../adapters/llm.js';
import { nextLessonIndex, type LessonPaceInput, type LessonPaceProgress } from '../../domain/lessonPace.js';

/**
 * 통화 지시서(Live 시스템 지시)를 만든다(S2-1). 입력은 세 가지뿐이다.
 *   1) 활성 목록의 현재 과(`lessonPace`로 고른다): 영어 제목, 그리고 데이터에 있을 때만 goal_en·key_phrases_en
 *   2) 「다시 말해 보기」 목표 최대 3개(영어 표현)
 *   3) 고정 규칙(`prompts/coach_instruction_en.md`)
 * 과 내용은 지어내지 않는다. 지시서 본문은 영어 전용이며 한국어(한글)와 장면 선택 문구가 들어가면 안 된다.
 * 같은 입력이면 같은 해시가 나온다(시각·난수 없음).
 */

export const INSTRUCTION_MAX_RETRIEVAL_GOALS = 3;
export const ENGLISH_BLOCK_START = '=== ENGLISH-ONLY BLOCK ===';
export const ENGLISH_BLOCK_END = '=== END ENGLISH-ONLY BLOCK ===';

export type InstructionBuildErrorCode =
  | 'MISSING_ENGLISH_TITLE'
  | 'NON_ENGLISH_INPUT'
  | 'EMPTY_LESSON_LIST'
  | 'TOO_MANY_RETRIEVAL_GOALS'
  | 'EMPTY_RETRIEVAL_GOAL'
  | 'RULES_NOT_ENGLISH'
  | 'BAD_TOKEN_COUNT'
  | 'VALIDATION_FAILED';

export class InstructionBuildError extends Error {
  constructor(
    readonly code: InstructionBuildErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'InstructionBuildError';
  }
}

export interface InstructionLesson {
  title_en: string;
  goal_en: string;
  key_phrases_en: readonly string[];
}

export interface RetrievalGoal {
  mistake_id: string;
  /** 사용자가 이번 통화에서 스스로 말해야 하는 자연스러운 영어 표현. */
  target_phrase_en: string;
}

export interface InstructionInput {
  /** 활성 목록(기본 과 + 끼워 넣은 사용자 주제를 합친 유효 목록). */
  lessons: readonly InstructionLesson[];
  plan: LessonPaceInput;
  progress: LessonPaceProgress;
  retrieval_goals: readonly RetrievalGoal[];
}

export interface ComposedInstruction {
  text: string;
  kickoff_text: string;
  lesson_index: number;
  completed: boolean;
}

// --- 검증기(스냅샷 시험이 쓴다) ---

export type InstructionViolation = 'missing_english_block' | 'non_english_text' | 'scene_selection';

const HANGUL = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힯ힰ-퟿]/;

// 사용자에게 장면(상황)을 고르게 하는 문구. 장면은 과가 정하고 코치가 이끈다.
const SCENE_SELECTION_PATTERNS: readonly RegExp[] = [
  /\b(choose|pick|select|decide on)\b[^.\n]{0,40}\b(scenes?|scenarios?|situations?|settings?)\b/i,
  /\bwhich (scene|scenario|situation)\b/i,
  /\bscene[- ]selection\b/i,
  /\b(scene|scenario) (menu|options?|list)\b/i,
  /\bwhat (kind|type) of (scene|scenario|situation)\b/i,
];

export function containsHangul(value: string): boolean {
  return HANGUL.test(value);
}

/**
 * 지시서 본문 검사. 세 가지를 잡는다: 맨 앞 English-only 블록이 없음 / 한글이 섞임 / 장면 선택 문구.
 * `rules`를 주면 블록 안에 고정 규칙 전문이 그대로 들어 있는지도 본다.
 */
export function validateInstruction(text: string, options: { rules?: string } = {}): { ok: boolean; violations: InstructionViolation[] } {
  const violations: InstructionViolation[] = [];
  const endIndex = text.indexOf(ENGLISH_BLOCK_END);
  let blockOk = text.startsWith(ENGLISH_BLOCK_START + '\n') && endIndex > ENGLISH_BLOCK_START.length;
  if (blockOk) {
    const block = text.slice(ENGLISH_BLOCK_START.length, endIndex).trim();
    blockOk = block.length > 0 && !HANGUL.test(block) && (options.rules === undefined || block.includes(options.rules));
  }
  if (!blockOk) violations.push('missing_english_block');
  if (HANGUL.test(text)) violations.push('non_english_text');
  if (SCENE_SELECTION_PATTERNS.some((pattern) => pattern.test(text))) violations.push('scene_selection');
  return { ok: violations.length === 0, violations };
}

// --- 고정 규칙 읽기 ---

function findPromptsDir(startDir: string): string {
  let dir = startDir;
  for (;;) {
    const candidate = path.join(dir, 'prompts');
    if (existsSync(path.join(candidate, 'coach_instruction_en.md'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new InstructionBuildError('RULES_NOT_ENGLISH', 'prompts/coach_instruction_en.md not found');
    dir = parent;
  }
}

let cachedRules: string | undefined;

/** 고정 규칙 전문(개행 정규화·앞뒤 공백 제거). 영어 전용이 아니면 던진다. */
export function loadCoachRules(): string {
  if (cachedRules === undefined) {
    const dir = findPromptsDir(path.dirname(fileURLToPath(import.meta.url)));
    const rules = readFileSync(path.join(dir, 'coach_instruction_en.md'), 'utf8').replace(/\r\n/g, '\n').trim();
    if (rules.length === 0 || HANGUL.test(rules)) {
      throw new InstructionBuildError('RULES_NOT_ENGLISH', 'coach_instruction_en.md must be non-empty English only');
    }
    cachedRules = rules;
  }
  return cachedRules;
}

// --- 조립 ---

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function englishField(name: string, value: unknown): string {
  const text = typeof value === 'string' ? oneLine(value) : '';
  if (HANGUL.test(text)) {
    throw new InstructionBuildError('NON_ENGLISH_INPUT', `${name} contains Korean; the instruction body must be English only`);
  }
  return text;
}

/** 지시서 본문과 킥오프를 조립한다(순수·결정론적). 토큰 수는 `buildInstruction`이 `Llm.countTokens`로 얻는다. */
export function composeInstruction(input: InstructionInput, rules: string = loadCoachRules()): ComposedInstruction {
  if (input.lessons.length === 0) {
    throw new InstructionBuildError('EMPTY_LESSON_LIST', 'the active lesson list is empty');
  }
  if (input.retrieval_goals.length > INSTRUCTION_MAX_RETRIEVAL_GOALS) {
    throw new InstructionBuildError(
      'TOO_MANY_RETRIEVAL_GOALS',
      `at most ${INSTRUCTION_MAX_RETRIEVAL_GOALS} retrieval goals are allowed, got ${input.retrieval_goals.length}`,
    );
  }
  const { index, completed } = nextLessonIndex(input.plan, input.progress, input.lessons.length);
  const lesson = input.lessons[index] as InstructionLesson;
  const title = englishField(`lessons[${index}].title_en`, lesson.title_en);
  if (title.length === 0) {
    throw new InstructionBuildError('MISSING_ENGLISH_TITLE', `lessons[${index}] has no English title (title_en)`);
  }
  const goal = englishField(`lessons[${index}].goal_en`, lesson.goal_en);
  const keyPhrases = (lesson.key_phrases_en ?? [])
    .map((phrase, i) => englishField(`lessons[${index}].key_phrases_en[${i}]`, phrase))
    .filter((phrase) => phrase.length > 0);
  const goals = input.retrieval_goals.map((item, i) => {
    const phrase = englishField(`retrieval_goals[${i}].target_phrase_en`, item.target_phrase_en);
    if (phrase.length === 0) {
      throw new InstructionBuildError('EMPTY_RETRIEVAL_GOAL', `retrieval_goals[${i}] has an empty target phrase`);
    }
    return phrase;
  });

  const lines: string[] = [ENGLISH_BLOCK_START, rules, ENGLISH_BLOCK_END, '', 'LESSON FOR THIS CALL', `Lesson ${index + 1} of ${input.lessons.length}: ${title}`];
  if (goal.length > 0) lines.push(`Lesson goal: ${goal}`);
  if (keyPhrases.length > 0) {
    lines.push('Key phrases (let the learner produce these; do not say them first):');
    for (const phrase of keyPhrases) lines.push(`- ${phrase}`);
  }
  if (completed) {
    lines.push('The learner has already finished every lesson in this list. Use this call to review this final lesson freely.');
  } else if (index === input.lessons.length - 1) {
    lines.push('This is the final lesson in the list.');
  }
  lines.push('');
  if (goals.length === 0) {
    lines.push('RETRIEVAL GOALS: none for this call. Focus on the lesson.');
  } else {
    lines.push('RETRIEVAL GOALS (phrases the learner should now say on their own):');
    goals.forEach((phrase, i) => lines.push(`${i + 1}. ${phrase}`));
    lines.push('Create a natural moment for each goal, one at a time, and use the two stages of prompting. Never say a goal phrase first.');
  }

  const kickoff = completed
    ? `Start the call now. Greet the learner warmly in English and review the lesson: "${title}".`
    : `Start the call now. Greet the learner warmly in English and open today's lesson: "${title}".`;
  return { text: lines.join('\n'), kickoff_text: kickoff, lesson_index: index, completed };
}

export function hashInstruction(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 지시서를 만들고 토큰 수를 `Llm.countTokens`(역할 live)로 얻는다. 오프라인 토큰 추정은 쓰지 않는다. */
export async function buildInstruction(
  input: InstructionInput,
  deps: { llm: Pick<Llm, 'countTokens'> },
  rules?: string,
): Promise<BuiltInstruction> {
  const composed = composeInstruction(input, rules);
  const check = validateInstruction(composed.text, rules === undefined ? {} : { rules });
  if (!check.ok) {
    throw new InstructionBuildError('VALIDATION_FAILED', `built instruction failed validation: ${check.violations.join(', ')}`);
  }
  const tokens = await deps.llm.countTokens({ role: 'live', text: composed.text });
  if (!Number.isInteger(tokens) || tokens <= 0) {
    throw new InstructionBuildError('BAD_TOKEN_COUNT', 'Llm.countTokens must return a positive integer');
  }
  return { text: composed.text, hash: hashInstruction(composed.text), tokens, kickoff_text: composed.kickoff_text };
}
