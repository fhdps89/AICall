import { classifyTtsError, TtsError, type Tts } from '../../adapters/tts.js';
import { TTS_FLEX_TIMEOUT_MS, TTS_MIN_DURATION_RATIO, TTS_SEGMENT_MAX_CHARS, TTS_SEGMENT_TIMEOUT_MS } from '../../config/caps.js';
import { int16FromBytes } from '../../lib/audio/resample.js';
import { estimateSpeechSec, parseScriptText, type ScriptSpeaker } from './script.js';

/**
 * TTS 단계의 조각 나누기와 합성(설계서 §8).
 *  - 같은 화자의 이어진 줄을 600자([제안치]) 이하 조각으로 묶는다. 한 줄이 600자를 넘으면 문장 끝·공백에서 자른다.
 *  - 화자·스타일은 `speechMetadata`로만 넘긴다(조각 본문에는 읽을 말만, 화자 머리말 없음).
 *  - 조각마다 Flex 20초 1회 → 일반 대체(어댑터), 조각 전체 90초 타임아웃([제안치]).
 *  - 조각 길이가 대본 기반 예상의 50%([제안치]) 미만이면 무음·누락 실패(`NO_AUDIO`).
 */

export const TTS_STYLE =
  'Read this morning English lesson warmly and clearly. Korean lines in natural Korean; English lines in natural American English.';

export interface TtsSegment {
  speaker: ScriptSpeaker;
  text: string;
  /** 대본 기반 예상 길이(초). */
  expectedSec: number;
}

function splitLongText(text: string, maxChars: number): string[] {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return [text];
  const pieces: string[] = [];
  let rest = chars;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars).join('');
    let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '), window.lastIndexOf('요. '), window.lastIndexOf('다. '));
    cut = cut > 0 ? cut + 1 : window.lastIndexOf(' ');
    const cutChars = cut > 0 ? Array.from(window.slice(0, cut)).length : maxChars;
    pieces.push(rest.slice(0, cutChars).join('').trim());
    rest = rest.slice(cutChars);
  }
  const tail = rest.join('').trim();
  if (tail.length > 0) pieces.push(tail);
  return pieces.filter((piece) => piece.length > 0);
}

/** `script_text` → 합성 조각(순서 유지). */
export function segmentScript(scriptText: string, maxChars: number = TTS_SEGMENT_MAX_CHARS): TtsSegment[] {
  const segments: Array<{ speaker: ScriptSpeaker; text: string }> = [];
  for (const line of parseScriptText(scriptText)) {
    for (const piece of splitLongText(line.text, maxChars)) {
      const last = segments[segments.length - 1];
      if (last && last.speaker === line.speaker && Array.from(`${last.text} ${piece}`).length <= maxChars) {
        last.text = `${last.text} ${piece}`;
      } else {
        segments.push({ speaker: line.speaker, text: piece });
      }
    }
  }
  return segments.map((segment) => ({ ...segment, expectedSec: estimateSpeechSec(segment.text) }));
}

export interface SynthesizedSegment {
  pcm: Int16Array;
  durationSec: number;
}

export interface SynthesisResult {
  segments: SynthesizedSegment[];
  /** 돌려받은 합성 초 합계(조각 사이 무음 제외). */
  synthesizedSec: number;
  costUsd: number;
  flexSegments: number;
}

/** 합성 실패. 실패 전까지 받은 합성 초와 원가를 함께 싣는다(실패·폐기 합성 초 집계용). */
export class SynthesisFailedError extends Error {
  constructor(
    readonly ttsError: TtsError,
    readonly synthesizedSec: number,
    readonly costUsd: number,
  ) {
    super(`tts synthesis failed: ${ttsError.code}`);
    this.name = 'SynthesisFailedError';
  }
}

export interface SynthesisHooks {
  /** 조각마다 합성 전에 부른다(리스 하트비트). 던지면(리스 상실) 그대로 전파한다. */
  beforeSegment?: (index: number) => Promise<void>;
}

export async function synthesizeSegments(tts: Tts, segments: readonly TtsSegment[], hooks: SynthesisHooks = {}): Promise<SynthesisResult> {
  const out: SynthesizedSegment[] = [];
  let synthesizedSec = 0;
  let costUsd = 0;
  let flexSegments = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as TtsSegment;
    await hooks.beforeSegment?.(index);
    let result;
    try {
      result = await tts.synthesize(
        { text: segment.text, speechMetadata: { speaker: segment.speaker, style: TTS_STYLE } },
        { flexTimeoutMs: TTS_FLEX_TIMEOUT_MS, segmentTimeoutMs: TTS_SEGMENT_TIMEOUT_MS },
      );
    } catch (error) {
      throw new SynthesisFailedError(classifyTtsError(error), synthesizedSec, costUsd);
    }
    synthesizedSec += result.duration_sec;
    costUsd += Number.isFinite(result.cost_usd) && result.cost_usd > 0 ? result.cost_usd : 0;
    if (result.tier_used === 'flex') flexSegments += 1;
    if (result.duration_sec < TTS_MIN_DURATION_RATIO * segment.expectedSec) {
      throw new SynthesisFailedError(new TtsError('NO_AUDIO', 'segment shorter than half of expected'), synthesizedSec, costUsd);
    }
    out.push({ pcm: int16FromBytes(result.pcm24k), durationSec: result.duration_sec });
  }
  return { segments: out, synthesizedSec, costUsd, flexSegments };
}
