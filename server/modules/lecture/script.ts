import { z } from 'zod';
import type { Mistake } from '../../../shared/types/entities.js';
import { classifyLlmTransient, type Llm } from '../../adapters/llm.js';
import { LECTURE_SEGMENT_GAP_MS, LECTURE_TARGET_SEC, TTS_CHARS_PER_SEC } from '../../config/caps.js';
import { LectureLlmError, LectureLlmTransientError, loadLecturePrompt, sanitizeSpoken } from './prompts.js';

/**
 * 대본 단계(설계서 §8). 순서는 서버가 고정 조립한다:
 * 아침 인사 > 지난 통화에서 틀린 표현 > 어색한 이유와 알맞은 표현 정정 > 두 사람 예문 dialogue > 따라 말하기 > 다음 틀린 표현부터 반복 > 마무리.
 * 모델은 인사·이유·대화·따라 말하기·마무리 칸만 채우고, 틀린 표현과 알맞은 표현 문장은 실수 문서 값을 그대로 쓴다.
 * 재료가 1개뿐이면 대화와 따라 말하기를 2세트 넣는다. `script_text`는 `화자: 말` 한 줄씩이며, 화자 머리말은 TTS 본문에 넣지 않는다.
 */

export const LECTURE_LLM_TIMEOUT_MS = 60_000;
/** 형식 오류 때 다시 부르는 횟수를 포함한 총 시도 수. */
export const LECTURE_LLM_ATTEMPTS = 2;

export const FIRST_ITEM_INTRO = '지난 통화에서 틀린 표현이에요.';
export const NEXT_ITEM_INTRO = '다음 틀린 표현이에요.';

const Speaker = z.enum(['Coach', 'Partner']);
const LineSchema = z.object({ speaker: Speaker, text: z.string().min(1).max(400) }).strict();

export const LectureScriptOutputSchema = z
  .object({
    greeting_ko: z.string().min(1).max(600),
    items: z
      .array(
        z
          .object({
            mistake_id: z.string().min(1),
            why_ko: z.string().min(1).max(1500),
            dialogues: z.array(z.array(LineSchema).min(2).max(6)).min(1).max(2),
            repeat_en: z.array(z.array(z.string().min(1).max(300)).min(1).max(3)).min(1).max(2),
          })
          .strict(),
      )
      .min(1)
      .max(4),
    closing_ko: z.string().min(1).max(600),
  })
  .strict();

export type LectureScriptOutput = z.infer<typeof LectureScriptOutputSchema>;

export type ScriptSpeaker = z.infer<typeof Speaker>;
export interface ScriptLine {
  speaker: ScriptSpeaker;
  text: string;
}

export interface LengthCorrection {
  measured_sec: number;
  target_sec: number;
  previous_script: string;
}

/** 대본 기반 예상 말 길이(초): 글자 수 / 낭독 속도([추정]). */
export function estimateSpeechSec(text: string): number {
  return Array.from(text).length / TTS_CHARS_PER_SEC;
}

/** 대본 전체 글자 수 목표. 조각 사이 무음(약 30조각 × 300ms)을 뺀 말 길이에 맞춘다. */
export function targetScriptChars(targetSec: number = LECTURE_TARGET_SEC): number {
  const gapAllowanceSec = (30 * LECTURE_SEGMENT_GAP_MS) / 1000;
  return Math.round((targetSec - gapAllowanceSec) * TTS_CHARS_PER_SEC);
}

export function buildScriptPrompt(mistakes: readonly Mistake[], correction?: LengthCorrection): string {
  const payload: Record<string, unknown> = {
    target_chars: targetScriptChars(),
    items: mistakes.map((mistake) => ({
      mistake_id: mistake.mistake_id,
      category: mistake.category,
      user_phrase: mistake.user_phrase,
      natural_phrase: mistake.natural_phrase,
      reason_ko: mistake.reason_ko,
    })),
  };
  if (correction) {
    const deltaSec = correction.target_sec - correction.measured_sec;
    payload.length_correction = {
      measured_sec: Math.round(correction.measured_sec * 10) / 10,
      target_sec: correction.target_sec,
      direction: deltaSec > 0 ? 'longer' : 'shorter',
      chars_delta: Math.round(deltaSec * TTS_CHARS_PER_SEC),
      previous_script: correction.previous_script,
    };
  }
  return `${loadLecturePrompt('lecture_script.md')}\n\n## 입력\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n`;
}

function quote(text: string): string {
  return `"${text.replace(/"/g, "'")}"`;
}

/** 모델 출력 → 고정 순서 대본 줄. 항목 순서·id가 입력과 다르거나 1개 재료에 2세트가 없으면 거부(null). */
export function assembleScript(output: LectureScriptOutput, mistakes: readonly Mistake[]): ScriptLine[] | null {
  if (output.items.length !== mistakes.length) return null;
  const single = mistakes.length === 1;
  const lines: ScriptLine[] = [];
  const coach = (text: string): void => {
    const clean = sanitizeSpoken(text);
    if (clean.length > 0) lines.push({ speaker: 'Coach', text: clean });
  };
  coach(output.greeting_ko);
  for (let i = 0; i < mistakes.length; i += 1) {
    const mistake = mistakes[i] as Mistake;
    const item = output.items[i];
    if (!item || item.mistake_id !== mistake.mistake_id) return null;
    const sets = single ? 2 : 1;
    if (item.dialogues.length < sets || item.repeat_en.length < sets) return null;
    coach(`${i === 0 ? FIRST_ITEM_INTRO : NEXT_ITEM_INTRO} 이렇게 말씀하셨어요. ${quote(sanitizeSpoken(mistake.user_phrase))}`);
    coach(item.why_ko);
    coach(`알맞은 표현은 ${quote(sanitizeSpoken(mistake.natural_phrase))} 입니다.`);
    for (let set = 0; set < sets; set += 1) {
      coach(set === 0 ? '두 사람 대화로 들어 볼게요.' : '다른 대화로 한 번 더 들어 볼게요.');
      for (const line of item.dialogues[set] ?? []) {
        const clean = sanitizeSpoken(line.text);
        if (clean.length > 0) lines.push({ speaker: line.speaker, text: clean });
      }
      coach(set === 0 ? '이제 따라 말해 보세요.' : '한 번 더 따라 말해 보세요.');
      for (const sentence of item.repeat_en[set] ?? []) coach(sentence);
    }
  }
  coach(output.closing_ko);
  return lines;
}

export function scriptTextOf(lines: readonly ScriptLine[]): string {
  return lines.map((line) => `${line.speaker}: ${line.text}`).join('\n');
}

/** `script_text` → 줄. 머리말이 없는 줄은 Coach로 본다. */
export function parseScriptText(scriptText: string): ScriptLine[] {
  return scriptText
    .split('\n')
    .map((raw) => raw.trim())
    .filter((raw) => raw.length > 0)
    .map((raw) => {
      const match = /^(Coach|Partner)\s*:\s*(.*)$/.exec(raw);
      return match ? { speaker: match[1] as ScriptSpeaker, text: (match[2] as string).trim() } : { speaker: 'Coach' as const, text: raw };
    })
    .filter((line) => line.text.length > 0);
}

export interface ScriptResult {
  script_text: string;
  cost_usd: number;
}

/**
 * 대본 생성. 형식·조립 거부면 한 번 더 부른다. 그래도 안 되면 LectureLlmError('SCRIPT_FAILED').
 * 429·타임아웃은 다시 부르지 않고 LectureLlmTransientError로 올린다. 프롬프트·응답 본문은 오류에 싣지 않는다.
 */
export async function generateScript(
  llm: Pick<Llm, 'generateJson'>,
  mistakes: readonly Mistake[],
  correction?: LengthCorrection,
): Promise<ScriptResult> {
  const prompt = buildScriptPrompt(mistakes, correction);
  let cost = 0;
  let lastFailure = 'schema';
  for (let attempt = 1; attempt <= LECTURE_LLM_ATTEMPTS; attempt += 1) {
    let response: { data: unknown; cost_usd: number };
    try {
      response = await llm.generateJson<unknown>({ role: 'lecture_script', prompt, schema: LectureScriptOutputSchema, timeoutMs: LECTURE_LLM_TIMEOUT_MS });
    } catch (error) {
      const transient = classifyLlmTransient(error);
      if (transient !== null) throw new LectureLlmTransientError(transient);
      lastFailure = error instanceof Error ? error.name : 'unknown';
      continue;
    }
    cost += Number.isFinite(response.cost_usd) && response.cost_usd > 0 ? response.cost_usd : 0;
    const parsed = LectureScriptOutputSchema.safeParse(response.data);
    const lines = parsed.success ? assembleScript(parsed.data, mistakes) : null;
    if (lines !== null) return { script_text: scriptTextOf(lines), cost_usd: cost };
    lastFailure = parsed.success ? 'assembly' : 'schema';
  }
  throw new LectureLlmError('SCRIPT_FAILED', `lecture script rejected after ${LECTURE_LLM_ATTEMPTS} attempts (last: ${lastFailure})`);
}
