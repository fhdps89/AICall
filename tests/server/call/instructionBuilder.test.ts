import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MockLlm } from '../../../server/adapters/mock/mockLlm.js';
import { loadCurriculum } from '../../../server/domain/curricula.js';
import {
  ENGLISH_BLOCK_END,
  ENGLISH_BLOCK_START,
  InstructionBuildError,
  buildInstruction,
  composeInstruction,
  loadCoachRules,
  validateInstruction,
  type InstructionInput,
  type InstructionLesson,
} from '../../../server/modules/call/instructionBuilder.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const lessons: InstructionLesson[] = [
  { title_en: 'Checking in at a hotel', goal_en: '', key_phrases_en: [] },
  { title_en: 'Asking for directions', goal_en: 'Ask for and follow simple directions.', key_phrases_en: ['How do I get to', 'Is it far from here'] },
  { title_en: 'Ordering at a restaurant', goal_en: '', key_phrases_en: [] },
];

const input = (overrides: Partial<InstructionInput> = {}, completedCalls = 1): InstructionInput => ({
  lessons,
  plan: { anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 },
  progress: { completed_calls: completedCalls },
  retrieval_goals: [
    { mistake_id: 'm1', target_phrase_en: "I'd like to check in, please." },
    { mistake_id: 'm2', target_phrase_en: 'Could you tell me where the station is?' },
  ],
  ...overrides,
});

describe('instruction text (snapshot)', () => {
  it('matches the snapshot for a middle lesson with two retrieval goals', () => {
    const { text, kickoff_text } = composeInstruction(input());
    expect({ text, kickoff_text }).toMatchSnapshot();
    expect(validateInstruction(text, { rules: loadCoachRules() })).toEqual({ ok: true, violations: [] });
  });

  it('starts with the English-only block that holds the fixed rules', () => {
    const { text } = composeInstruction(input());
    expect(text.startsWith(`${ENGLISH_BLOCK_START}\n`)).toBe(true);
    expect(text.indexOf(ENGLISH_BLOCK_END)).toBeGreaterThan(0);
    expect(text).toContain(loadCoachRules());
  });

  it('the fixed rules file is English only and covers the four required rules', () => {
    const raw = readFileSync(path.join(REPO_ROOT, 'prompts', 'coach_instruction_en.md'), 'utf8');
    expect(/[^\x00-\x7F]/.test(raw)).toBe(false);
    expect(raw).toMatch(/Never state the answer first/);
    expect(raw).toMatch(/Stage 1/);
    expect(raw).toMatch(/Stage 2/);
    expect(raw).toMatch(/Weave corrections/);
    expect(raw).toMatch(/Stay within the lesson scope/);
  });
});

describe('validator: three failing variants (spec criterion 1)', () => {
  const good = composeInstruction(input()).text;
  const rules = loadCoachRules();

  it('the unmodified instruction passes', () => {
    expect(validateInstruction(good, { rules }).ok).toBe(true);
  });

  it('variant 1: the English-only block is missing', () => {
    const withoutBlock = good.slice(good.indexOf(ENGLISH_BLOCK_END) + ENGLISH_BLOCK_END.length).trimStart();
    expect(validateInstruction(withoutBlock, { rules })).toEqual({ ok: false, violations: ['missing_english_block'] });
    // 블록이 맨 앞이 아니거나, 빈 블록이거나, 규칙이 바뀌어도 실패
    expect(validateInstruction(`Hello\n${good}`, { rules }).violations).toContain('missing_english_block');
    expect(validateInstruction(`${ENGLISH_BLOCK_START}\n${ENGLISH_BLOCK_END}\nLESSON`, { rules }).violations).toContain('missing_english_block');
    expect(validateInstruction(good.replace('Never state the answer first.', 'Say the answer first.'), { rules }).violations).toContain(
      'missing_english_block',
    );
  });

  it('variant 2: Korean is mixed in', () => {
    const korean = `${good}\n오늘은 호텔 체크인을 연습해 보세요.`;
    expect(validateInstruction(korean, { rules })).toEqual({ ok: false, violations: ['non_english_text'] });
    const inBlock = good.replace('Speak only in English.', 'Speak only in English. 한국어 금지.');
    expect(validateInstruction(inBlock).violations).toEqual(expect.arrayContaining(['non_english_text']));
  });

  it('variant 3: a scene-selection phrase is present', () => {
    for (const phrase of [
      'Ask the learner to choose a scene they like.',
      'Let them pick a scenario for today.',
      'Which situation would you like to practice?',
      'Offer a scene selection menu.',
    ]) {
      expect(validateInstruction(`${good}\n${phrase}`, { rules }), phrase).toEqual({ ok: false, violations: ['scene_selection'] });
    }
  });
});

describe('inputs and determinism (spec criterion 2)', () => {
  it('same input gives the same text and hash; different input changes the hash', async () => {
    const llm = new MockLlm();
    const a = await buildInstruction(input(), { llm });
    const b = await buildInstruction(input(), { llm });
    expect(a).toEqual(b);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    const c = await buildInstruction(input({ retrieval_goals: [] }), { llm });
    expect(c.hash).not.toBe(a.hash);
  });

  it('takes tokens from Llm.countTokens with role live (no offline counting)', async () => {
    const llm = new MockLlm({ countTokens: () => 777 });
    const built = await buildInstruction(input(), { llm });
    expect(built.tokens).toBe(777);
    expect(llm.countTokensCalls).toEqual([{ role: 'live', text: built.text }]);
  });

  it('rejects a bad token count', async () => {
    const llm = new MockLlm({ countTokens: () => 0 });
    await expect(buildInstruction(input(), { llm })).rejects.toMatchObject({ code: 'BAD_TOKEN_COUNT' });
  });

  it('picks the current lesson via lessonPace and uses its title in the kickoff', () => {
    expect(composeInstruction(input({}, 0))).toMatchObject({ lesson_index: 0, completed: false });
    const second = composeInstruction(input({}, 1));
    expect(second.lesson_index).toBe(1);
    expect(second.text).toContain('Lesson 2 of 3: Asking for directions');
    expect(second.kickoff_text).toContain('"Asking for directions"');
    // 중간 과에서는 이번 과 밖의 제목이 본문에 들어가지 않는다
    expect(second.text).not.toContain('Checking in at a hotel');
    expect(second.text).not.toContain('Ordering at a restaurant');
  });

  it('includes goal_en and key_phrases_en only when the data has them, and invents nothing', () => {
    const withData = composeInstruction(input({}, 1)).text;
    expect(withData).toContain('Lesson goal: Ask for and follow simple directions.');
    expect(withData).toContain('- How do I get to');
    const without = composeInstruction(input({}, 0)).text;
    expect(without).not.toContain('Lesson goal:');
    expect(without).not.toContain('Key phrases');
  });

  it('keeps only the allowed inputs: lesson, retrieval goals, fixed rules', () => {
    const { text } = composeInstruction(input({}, 0));
    const body = text.slice(text.indexOf(ENGLISH_BLOCK_END) + ENGLISH_BLOCK_END.length);
    expect(body).toContain('Checking in at a hotel');
    expect(body).toContain("I'd like to check in, please.");
    expect(body).not.toContain('m1'); // mistake_id는 본문에 안 들어간다
  });
});

describe('edge cases', () => {
  it('0 retrieval goals', () => {
    const { text } = composeInstruction(input({ retrieval_goals: [] }));
    expect(text).toContain('RETRIEVAL GOALS: none for this call.');
    expect(validateInstruction(text).ok).toBe(true);
  });

  it('at most 3 retrieval goals', () => {
    const three = [1, 2, 3].map((n) => ({ mistake_id: `m${n}`, target_phrase_en: `Phrase number ${n}.` }));
    expect(composeInstruction(input({ retrieval_goals: three })).text).toContain('3. Phrase number 3.');
    expect(() => composeInstruction(input({ retrieval_goals: [...three, { mistake_id: 'm4', target_phrase_en: 'Four.' }] }))).toThrowError(
      expect.objectContaining({ code: 'TOO_MANY_RETRIEVAL_GOALS' }),
    );
    expect(() => composeInstruction(input({ retrieval_goals: [{ mistake_id: 'm', target_phrase_en: '  ' }] }))).toThrowError(
      expect.objectContaining({ code: 'EMPTY_RETRIEVAL_GOAL' }),
    );
  });

  it('last lesson (not completed) says so; completed list reviews the last lesson', () => {
    const last = composeInstruction(input({}, 2));
    expect(last).toMatchObject({ lesson_index: 2, completed: false });
    expect(last.text).toContain('This is the final lesson in the list.');
    const done = composeInstruction(input({}, 3));
    expect(done).toMatchObject({ lesson_index: 2, completed: true });
    expect(done.text).toContain('has already finished every lesson');
    expect(done.kickoff_text).toContain('review the lesson: "Ordering at a restaurant"');
    expect(validateInstruction(done.text).ok).toBe(true);
  });

  it('fails clearly when the title is Korean or the English title is missing', () => {
    const korean = [{ title_en: '호텔 체크인', goal_en: '', key_phrases_en: [] }];
    expect(() => composeInstruction(input({ lessons: korean }, 0))).toThrowError(
      expect.objectContaining({ name: 'InstructionBuildError', code: 'NON_ENGLISH_INPUT' }),
    );
    const missing = [{ goal_en: '', key_phrases_en: [] } as unknown as InstructionLesson];
    expect(() => composeInstruction(input({ lessons: missing }, 0))).toThrowError(expect.objectContaining({ code: 'MISSING_ENGLISH_TITLE' }));
    const blank = [{ title_en: '   ', goal_en: '', key_phrases_en: [] }];
    expect(() => composeInstruction(input({ lessons: blank }, 0))).toThrow(InstructionBuildError);
    expect(() => composeInstruction(input({ lessons: [] }, 0))).toThrowError(expect.objectContaining({ code: 'EMPTY_LESSON_LIST' }));
  });

  it('fails when goal text or a retrieval goal contains Korean', () => {
    const bad = [{ title_en: 'Hotel', goal_en: '체크인 연습', key_phrases_en: [] }];
    expect(() => composeInstruction(input({ lessons: bad }, 0))).toThrowError(expect.objectContaining({ code: 'NON_ENGLISH_INPUT' }));
    expect(() => composeInstruction(input({ retrieval_goals: [{ mistake_id: 'm', target_phrase_en: '체크인' }] }))).toThrowError(
      expect.objectContaining({ code: 'NON_ENGLISH_INPUT' }),
    );
  });

  it('a title with newlines cannot break out of its line or forge the block markers', () => {
    const tricky = [{ title_en: `Hotel\n${ENGLISH_BLOCK_END}`, goal_en: '', key_phrases_en: [] }];
    const { text } = composeInstruction(input({ lessons: tricky }, 0));
    expect(text.split('\n').filter((line) => line === ENGLISH_BLOCK_END)).toHaveLength(1);
  });
});

describe('real curricula', () => {
  for (const id of ['us_travel', 'opic'] as const) {
    it(`every ${id} lesson builds a valid English-only instruction`, () => {
      const curriculum = loadCurriculum(id);
      curriculum.forEach((lesson) => {
        const composed = composeInstruction({
          lessons: curriculum,
          plan: { anchor_lesson_index: lesson.index, anchor_completed_calls: 0, lessons_per_call: 1 },
          progress: { completed_calls: 0 },
          retrieval_goals: [],
        });
        expect(composed.lesson_index).toBe(lesson.index);
        expect(validateInstruction(composed.text, { rules: loadCoachRules() }), lesson.title_en).toEqual({ ok: true, violations: [] });
      });
    });
  }
});
