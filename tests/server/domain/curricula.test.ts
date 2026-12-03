import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CurriculumFormatError,
  CurriculumLessonSchema,
  incompleteLessonIndexes,
  loadCurriculum,
  validateCurriculumFile,
} from '../../../server/domain/curricula.js';
import type { CurriculumId } from '../../../shared/types/common.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HANDOFF = '/workspace/collab/onecall_rebuild_20261201/handoff/S1-2/curriculum_titles_from_defaultGoals.json';

const lesson = (index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  index,
  title_en: `Lesson ${index}`,
  goal_en: '',
  key_phrases_en: [],
  ...overrides,
});

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const EXPECTED_COUNTS: Record<CurriculumId, number> = { us_travel: 13, opic: 14 };

describe.each(['us_travel', 'opic'] as const)('curricula/%s.json', (id) => {
  const raw = readJson(path.join(REPO_ROOT, 'curricula', `${id}.json`));

  it('passes validateCurriculumFile with the expected lesson count', () => {
    const file = validateCurriculumFile(raw);
    expect(file).toHaveLength(EXPECTED_COUNTS[id]);
  });

  it('has index 0..n-1 without gaps and exactly the four spec fields per lesson', () => {
    const lessons = raw as Array<Record<string, unknown>>;
    expect(lessons.map((l) => l.index)).toEqual(lessons.map((_, i) => i));
    for (const item of lessons) {
      expect(Object.keys(item).sort()).toEqual(['goal_en', 'index', 'key_phrases_en', 'title_en']);
    }
  });

  // 전달 폴더는 박스에만 있다. CI 등 없는 곳에서는 건너뛴다.
  it.skipIf(!existsSync(HANDOFF))('matches the handoff titles verbatim with the index shifted from 1-based to 0-based', () => {
    const source = readJson(HANDOFF) as Record<string, Array<{ source_index: number; title_en: string }>>;
    const rows = source[id] as Array<{ source_index: number; title_en: string }>;
    const lessons = raw as Array<{ index: number; title_en: string }>;
    expect(lessons).toHaveLength(rows.length);
    rows.forEach((row, position) => {
      expect(row.source_index).toBe(position + 1);
      expect(lessons[position]).toMatchObject({ index: row.source_index - 1, title_en: row.title_en });
    });
  });

  it('loads through loadCurriculum (found by walking up from the module location)', () => {
    const loaded = loadCurriculum(id);
    expect(loaded).toEqual(raw);
    expect(loadCurriculum(id)).toBe(loaded);
  });

  it('documents the content gap: every lesson is incomplete (no goal_en in the source data)', () => {
    // 원본(defaultGoals)에는 title만 있고 goal_en·key_phrases_en이 없다. 지어내지 않고 비워 둔다.
    // 이후 단계는 incompleteLessonIndexes에 든 과를 수업에 쓰기 전에 채워야 한다.
    const file = loadCurriculum(id);
    expect(incompleteLessonIndexes(file)).toEqual(file.map((l) => l.index));
    expect(file.every((l) => l.key_phrases_en.length === 0)).toBe(true);
  });
});

describe('validateCurriculumFile', () => {
  it('accepts a minimal one-lesson file', () => {
    expect(validateCurriculumFile([lesson(0)])).toHaveLength(1);
  });

  it('accepts an empty key_phrases_en and an empty goal_en', () => {
    expect(() => validateCurriculumFile([lesson(0, { goal_en: '', key_phrases_en: [] })])).not.toThrow();
    expect(() => validateCurriculumFile([lesson(0, { goal_en: 'Order food', key_phrases_en: ['a table for two'] })])).not.toThrow();
  });

  it('rejects an index that starts at 1', () => {
    expect(() => validateCurriculumFile([lesson(1), lesson(2)])).toThrow(CurriculumFormatError);
  });

  it('rejects gaps, duplicates and out-of-order indexes', () => {
    expect(() => validateCurriculumFile([lesson(0), lesson(2)])).toThrow(CurriculumFormatError);
    expect(() => validateCurriculumFile([lesson(0), lesson(1), lesson(1)])).toThrow(CurriculumFormatError);
    expect(() => validateCurriculumFile([lesson(0), lesson(2), lesson(1)])).toThrow(CurriculumFormatError);
  });

  it('rejects empty, non-array and malformed input', () => {
    for (const bad of [[], {}, null, 'x', [null], [lesson(0, { title_en: '' })], [lesson(0, { goal_en: 3 })], [lesson(0, { key_phrases_en: 'a' })]]) {
      expect(() => validateCurriculumFile(bad), JSON.stringify(bad)).toThrow(CurriculumFormatError);
    }
  });

  it('rejects extra and missing fields (strict, exactly four fields)', () => {
    expect(() => validateCurriculumFile([lesson(0, { extra: 1 })])).toThrow(CurriculumFormatError);
    const withoutGoal = lesson(0);
    delete withoutGoal.goal_en;
    expect(() => validateCurriculumFile([withoutGoal])).toThrow(CurriculumFormatError);
    expect(CurriculumLessonSchema.safeParse(lesson(0)).success).toBe(true);
  });
});

describe('incompleteLessonIndexes', () => {
  it('returns only the lessons whose goal_en is empty or blank', () => {
    const file = validateCurriculumFile([lesson(0, { goal_en: 'ok' }), lesson(1), lesson(2, { goal_en: '  ' }), lesson(3, { goal_en: 'ok' })]);
    expect(incompleteLessonIndexes(file)).toEqual([1, 2]);
  });
});

describe('loadCurriculum', () => {
  it('rejects an unknown curriculum id before touching the file system', () => {
    expect(() => loadCurriculum('../server' as CurriculumId)).toThrow();
  });
});
