import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 강의 프롬프트 파일 이름(저장소 `prompts/`). */
export type LecturePromptName = 'lecture_script.md' | 'lecture_quiz.md';

export class LectureLlmError extends Error {
  constructor(
    readonly code: 'SCRIPT_FAILED' | 'QUIZ_FAILED' | 'PROMPT_MISSING',
    message: string,
  ) {
    super(message);
    this.name = 'LectureLlmError';
  }
}

function findPromptsDir(startDir: string, name: LecturePromptName): string {
  let dir = startDir;
  for (;;) {
    const candidate = path.join(dir, 'prompts');
    if (existsSync(path.join(candidate, name))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new LectureLlmError('PROMPT_MISSING', `prompts/${name} not found`);
    dir = parent;
  }
}

const cache = new Map<LecturePromptName, string>();

/** 프롬프트 본문(HTML 주석 블록은 지운다). 처음 읽을 때만 파일을 연다. */
export function loadLecturePrompt(name: LecturePromptName): string {
  let body = cache.get(name);
  if (body === undefined) {
    const dir = findPromptsDir(path.dirname(fileURLToPath(import.meta.url)), name);
    body = readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '').trim();
    if (body.length === 0) throw new LectureLlmError('PROMPT_MISSING', `prompts/${name} is empty`);
    cache.set(name, body);
  }
  return body;
}

/**
 * 모델이 쓴 한 칸을 읽을 말만 남긴다: 줄바꿈을 공백으로, 대괄호·괄호·별표로 감싼 연출 지시와 화자 머리말을 지우고,
 * 「어제 통화」는 「지난 통화」로 바꾼다(스타일·화자 지시는 `speechMetadata`로만 간다).
 */
export function sanitizeSpoken(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\*[^*]*\*/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/^\s*(Coach|Partner)\s*:\s*/i, '')
    .replace(/어제\s*통화/g, '지난 통화')
    .replace(/\s+/g, ' ')
    .trim();
}
