import { TTS_SAMPLE_RATE_HZ } from '../../adapters/tts.js';
import {
  LECTURE_MAX_SEC,
  LECTURE_MIN_SEC,
  LECTURE_PAD_MAX_SEC,
  LECTURE_RESYNTH_BELOW_SEC,
  LECTURE_SEGMENT_GAP_MS,
} from '../../config/caps.js';
import { encodeMp3, RECORDING_SAMPLE_RATE_HZ, type EncodeOptions } from '../../lib/audio/encodeMp3.js';
import { resamplePcm16 } from '../../lib/audio/resample.js';
import type { SynthesizedSegment } from './tts.js';

/**
 * 길이 맞춤(설계서 §8). 최종 길이는 조각 합 + 조각 사이 300ms 무음 + 마무리 뒤 무음.
 *  - 360~370초: 그대로.
 *  - 352~360초 미만: 마무리 뒤 무음을 최대 8초 붙여 360초로 맞춘다.
 *  - 352초 미만 또는 370초 초과: 대본만 길이 보정해 1회 재합성(호출자가 stage_attempts에 넣는다).
 * 재합성 뒤에도 범위 밖이면 ready 커밋하지 않는다.
 */

export type LengthDecision = { kind: 'accept'; padSec: 0 } | { kind: 'pad'; padSec: number } | { kind: 'resynth' };

/** 조각 사이 무음을 넣은 길이(초). 마무리 뒤 무음은 뺀다. */
export function timelineDurationSec(segmentSecs: readonly number[], gapMs: number = LECTURE_SEGMENT_GAP_MS): number {
  if (segmentSecs.length === 0) return 0;
  const speech = segmentSecs.reduce((sum, sec) => sum + sec, 0);
  return speech + ((segmentSecs.length - 1) * gapMs) / 1000;
}

export function decideLength(durationSec: number): LengthDecision {
  if (!Number.isFinite(durationSec) || durationSec > LECTURE_MAX_SEC || durationSec < LECTURE_RESYNTH_BELOW_SEC) return { kind: 'resynth' };
  if (durationSec < LECTURE_MIN_SEC) {
    return { kind: 'pad', padSec: Math.min(LECTURE_PAD_MAX_SEC, LECTURE_MIN_SEC - durationSec) };
  }
  return { kind: 'accept', padSec: 0 };
}

/** 길이가 최종 허용 범위(360~370초) 안인가. */
export function withinLectureRange(durationSec: number): boolean {
  return durationSec >= LECTURE_MIN_SEC && durationSec <= LECTURE_MAX_SEC;
}

/** 24kHz 조각들을 300ms 무음으로 잇고 끝에 `padSec` 무음을 붙인다(24kHz). */
export function assembleTimeline(segments: readonly SynthesizedSegment[], padSec: number, gapMs: number = LECTURE_SEGMENT_GAP_MS): Int16Array {
  const gapSamples = Math.round((gapMs / 1000) * TTS_SAMPLE_RATE_HZ);
  const padSamples = Math.max(0, Math.ceil(padSec * TTS_SAMPLE_RATE_HZ));
  const speechSamples = segments.reduce((sum, segment) => sum + segment.pcm.length, 0);
  const total = speechSamples + Math.max(0, segments.length - 1) * gapSamples + padSamples;
  const out = new Int16Array(total);
  let offset = 0;
  segments.forEach((segment, index) => {
    if (index > 0) offset += gapSamples;
    out.set(segment.pcm, offset);
    offset += segment.pcm.length;
  });
  return out;
}

export interface LectureAudio {
  mp3: Buffer;
  /** 최종 길이(초, 무음 포함). */
  durationSec: number;
  padSec: number;
  encoder: 'ffmpeg' | 'lamejs';
}

/** 조각 → 무음 잇기 → 44.1kHz 리샘플 → 192k CBR 모노 MP3. 길이 판정은 호출자가 먼저 한다. */
export async function buildLectureAudio(segments: readonly SynthesizedSegment[], padSec: number, options: EncodeOptions = {}): Promise<LectureAudio> {
  const pcm24 = assembleTimeline(segments, padSec);
  const pcm44 = resamplePcm16(pcm24, TTS_SAMPLE_RATE_HZ, RECORDING_SAMPLE_RATE_HZ);
  const encoded = await encodeMp3(pcm44, options);
  return { mp3: encoded.buffer, durationSec: pcm24.length / TTS_SAMPLE_RATE_HZ, padSec, encoder: encoded.encoder };
}
