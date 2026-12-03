/**
 * 사용자 16kHz PCM과 AI 24kHz PCM을 `t0 = started_at` 기준 44.1kHz 모노 한 트랙으로 섞는다(S3-1, TG 4512 9-2, §3.5 알고리즘 3).
 * 순수 함수다(파일·시계·전역 상태 없음). 시각은 모두 `t0`에서 잰 ms다.
 *  - `placeFrames`: 서버가 프레임을 받은 시각(`recvMs`)을 재생 시각으로 바꾼다. 실시간 오디오는 겹쳐 재생되지 않으므로
 *    `start = max(recvMs, 이전 프레임 끝)`이다. 받은 시각을 모르는 프레임(IndexedDB 조각)은 앞 프레임 바로 뒤에 붙인다.
 *  - `mixTracks`: 구간마다 선형 보간으로 44.1kHz로 바꿔 시간축에서 더한다. 합이 0.98(만점 대비)을 넘으면 통째로 줄여 클리핑을 막는다.
 */

export const MIX_SAMPLE_RATE_HZ = 44_100;
/** 정규화 기준 피크(만점 1.0 대비). */
export const MIX_PEAK_LIMIT = 0.98;
/** 이어 붙이는 구간 사이 틈이 이 안이면 한 구간으로 합친다. */
const COALESCE_GAP_MS = 1;

export interface PcmSegment {
  /** `t0`에서 잰 시작 ms(0 이상). */
  startMs: number;
  /** 16-bit 모노 PCM. */
  pcm: Int16Array;
  sampleRate: number;
}

export interface FrameInput {
  /** 서버가 받은 시각(`t0`에서 잰 ms). 모르면 null. */
  recvMs: number | null;
  durationMs: number;
}

export interface PlacedFrame {
  startMs: number;
  durationMs: number;
}

/** 프레임을 순서대로 놓는다. 입력 순서가 곧 재생 순서다. */
export function placeFrames(frames: readonly FrameInput[]): PlacedFrame[] {
  const placed: PlacedFrame[] = [];
  let cursorMs = 0;
  for (const frame of frames) {
    const recv = frame.recvMs === null ? null : Math.max(0, frame.recvMs);
    const startMs = recv === null ? cursorMs : Math.max(recv, cursorMs);
    placed.push({ startMs, durationMs: frame.durationMs });
    cursorMs = startMs + frame.durationMs;
  }
  return placed;
}

export function pcmDurationMs(samples: number, sampleRate: number): number {
  return (samples / sampleRate) * 1000;
}

/** 이어지는 구간(앞 끝과 뒤 시작이 거의 맞닿음)을 합친다. 입력은 시작 시각 순이어야 한다. */
export function coalesceSegments(segments: readonly PcmSegment[]): PcmSegment[] {
  const runs: Array<{ startMs: number; sampleRate: number; endMs: number; parts: Int16Array[] }> = [];
  for (const segment of segments) {
    const last = runs[runs.length - 1];
    const endMs = segment.startMs + pcmDurationMs(segment.pcm.length, segment.sampleRate);
    if (last && last.sampleRate === segment.sampleRate && Math.abs(segment.startMs - last.endMs) <= COALESCE_GAP_MS) {
      last.parts.push(segment.pcm);
      last.endMs = endMs;
    } else {
      runs.push({ startMs: segment.startMs, sampleRate: segment.sampleRate, endMs, parts: [segment.pcm] });
    }
  }
  return runs.map((run) => {
    const total = run.parts.reduce((sum, part) => sum + part.length, 0);
    const pcm = new Int16Array(total);
    let offset = 0;
    for (const part of run.parts) {
      pcm.set(part, offset);
      offset += part.length;
    }
    return { startMs: run.startMs, pcm, sampleRate: run.sampleRate };
  });
}

export interface MixResult {
  /** 44.1kHz 16-bit 모노. */
  samples: Int16Array;
  /** 정규화 전 피크(만점 1.0 대비). */
  peakBefore: number;
  /** 곱한 배율(1이면 그대로). */
  scale: number;
  durationMs: number;
}

function addSegment(acc: Float32Array, segment: PcmSegment): void {
  const startOut = Math.round((segment.startMs / 1000) * MIX_SAMPLE_RATE_HZ);
  const ratio = segment.sampleRate / MIX_SAMPLE_RATE_HZ;
  const outLen = Math.floor(segment.pcm.length / ratio);
  const last = segment.pcm.length - 1;
  for (let i = 0; i < outLen; i += 1) {
    const target = startOut + i;
    if (target >= acc.length) break;
    const pos = i * ratio;
    const base = Math.floor(pos);
    const frac = pos - base;
    const a = segment.pcm[base] ?? 0;
    const b = segment.pcm[Math.min(base + 1, last)] ?? a;
    acc[target] = (acc[target] ?? 0) + (a + (b - a) * frac) / 32768;
  }
}

export function mixTracks(user: readonly PcmSegment[], ai: readonly PcmSegment[]): MixResult {
  const all = [...user, ...ai];
  let totalOut = 0;
  for (const segment of all) {
    const startOut = Math.round((segment.startMs / 1000) * MIX_SAMPLE_RATE_HZ);
    totalOut = Math.max(totalOut, startOut + Math.floor((segment.pcm.length * MIX_SAMPLE_RATE_HZ) / segment.sampleRate));
  }
  const acc = new Float32Array(totalOut);
  for (const segment of all) addSegment(acc, segment);
  let peak = 0;
  for (let i = 0; i < acc.length; i += 1) {
    const magnitude = Math.abs(acc[i] as number);
    if (magnitude > peak) peak = magnitude;
  }
  const scale = peak > MIX_PEAK_LIMIT ? MIX_PEAK_LIMIT / peak : 1;
  const samples = new Int16Array(acc.length);
  for (let i = 0; i < acc.length; i += 1) {
    const value = Math.round((acc[i] as number) * scale * 32768);
    samples[i] = Math.max(-32767, Math.min(32767, value));
  }
  return { samples, peakBefore: peak, scale, durationMs: pcmDurationMs(samples.length, MIX_SAMPLE_RATE_HZ) };
}
