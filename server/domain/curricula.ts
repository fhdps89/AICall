import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { CurriculumId } from '../../shared/types/common.js';
import type { CurriculumFile } from '../../shared/types/entities.js';
import { CurriculumIdSchema, NonEmptyString, NonNegativeInt } from '../lib/schema/common.js';

// goal_en은 빈 문자열을 허용한다(§3.1 타입이 string). 현재 과 데이터는 원본에 goal_en·key_phrases_en이 없어 비어 있다.
export const CurriculumLessonSchema = z
  .object({
    index: NonNegativeInt,
    title_en: NonEmptyString,
    goal_en: z.string(),
    key_phrases_en: z.array(z.string()),
  })
  .strict();

export class CurriculumFormatError extends Error {
  readonly code = 'CURRICULUM_FORMAT';
  constructor(message: string) {
    super(message);
    this.name = 'CurriculumFormatError';
  }
}

/** index가 0부터 빈틈없이 1씩 증가하고 과가 1개 이상인지 포함해 형식을 검증한다. */
export function validateCurriculumFile(data: unknown): CurriculumFile {
  if (!Array.isArray(data) || data.length === 0) {
    throw new CurriculumFormatError('curriculum must be a non-empty array');
  }
  const lessons: CurriculumFile = [];
  data.forEach((item: unknown, position) => {
    const parsed = CurriculumLessonSchema.safeParse(item);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new CurriculumFormatError(
        `lesson at position ${position}: ${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'invalid'}`,
      );
    }
    if (parsed.data.index !== position) {
      throw new CurriculumFormatError(
        `lesson at position ${position} has index ${parsed.data.index}; indexes must start at 0 and increase by 1 without gaps`,
      );
    }
    lessons.push(parsed.data);
  });
  return lessons;
}

/** goal_en이 비어 있는 과의 index. 내용 공백(content gap)이라 이후 단계가 이 과를 쓰기 전에 거부할 수 있게 한다. */
export function incompleteLessonIndexes(file: CurriculumFile): number[] {
  return file.filter((lesson) => lesson.goal_en.trim().length === 0).map((lesson) => lesson.index);
}

// tsx(server/domain)와 빌드 결과(dist/server/domain) 양쪽에서 저장소 루트의 curricula/를 찾는다.
function findCurriculaDir(startDir: string): string {
  let dir = startDir;
  for (;;) {
    const candidate = path.join(dir, 'curricula');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new CurriculumFormatError('curricula directory not found');
    }
    dir = parent;
  }
}

const cache = new Map<CurriculumId, CurriculumFile>();

export function loadCurriculum(id: CurriculumId): CurriculumFile {
  const curriculumId = CurriculumIdSchema.parse(id);
  const cached = cache.get(curriculumId);
  if (cached) {
    return cached;
  }
  const dir = findCurriculaDir(path.dirname(fileURLToPath(import.meta.url)));
  const raw: unknown = JSON.parse(readFileSync(path.join(dir, `${curriculumId}.json`), 'utf8'));
  const file = Object.freeze(validateCurriculumFile(raw).map((lesson) => Object.freeze(lesson))) as CurriculumFile;
  cache.set(curriculumId, file);
  return file;
}
