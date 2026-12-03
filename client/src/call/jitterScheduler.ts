// 출처: 백업 브랜치 backup/v2.10.0-pre-v2-20261203의 src/services/providers/audioPlaybackScheduler.ts(handoff/S2-2/jitterScheduler.ts 사본).
// 적응형 리드 버퍼 지터 스케줄러. 알고리즘·상수는 바꾸지 않았다. 아래 `pcm16leToFloat32`만 재생 쪽 공용으로 더했다.
// 이 파일은 DOM·다른 모듈을 가져오지 않는다(서버 쪽 vitest에서 그대로 시험한다).

export const BASE_LEAD_SEC = 0.12;
export const MAX_LEAD_SEC = 0.4;
export const LEAD_STEP_SEC = 0.06;
export const NEW_UTTERANCE_GAP_SEC = 1.0;

const CLEAN_CHUNKS_FOR_DECAY = 50;

export interface PlaybackSchedulerState {
  nextPlaybackTime: number;
  leadSec: number;
  underruns: number;
  cleanChunks: number;
  hasScheduled: boolean;
}

export interface ScheduleChunkInput {
  now: number;
  durationSec: number;
}

export interface ScheduleChunkResult {
  startTime: number;
  underrun: boolean;
  newUtterance: boolean;
}

/**
 * Create a fresh jitter-buffer playback scheduler state for a new call or AudioContext.
 */
export function createScheduler(initialNow: number = 0): PlaybackSchedulerState {
  return {
    nextPlaybackTime: initialNow,
    leadSec: BASE_LEAD_SEC,
    underruns: 0,
    cleanChunks: 0,
    hasScheduled: false,
  };
}

/**
 * Schedule an incoming PCM audio chunk with an adaptive lead buffer to avoid underrun gaps.
 */
export function scheduleChunk(state: PlaybackSchedulerState, input: ScheduleChunkInput): ScheduleChunkResult {
  const { now, durationSec } = input;
  let startTime: number;
  let underrun = false;
  let newUtterance = false;

  if (!state.hasScheduled || now - state.nextPlaybackTime >= NEW_UTTERANCE_GAP_SEC) {
    newUtterance = true;
    startTime = now + state.leadSec;
    state.hasScheduled = true;
  } else if (state.nextPlaybackTime >= now) {
    startTime = state.nextPlaybackTime;
    state.cleanChunks += 1;
    if (state.cleanChunks >= CLEAN_CHUNKS_FOR_DECAY) {
      state.cleanChunks = 0;
      state.leadSec = Math.max(BASE_LEAD_SEC, state.leadSec - LEAD_STEP_SEC / 2);
    }
  } else {
    underrun = true;
    state.underruns += 1;
    state.cleanChunks = 0;
    state.leadSec = Math.min(MAX_LEAD_SEC, state.leadSec + LEAD_STEP_SEC);
    startTime = now + state.leadSec;
  }

  state.nextPlaybackTime = startTime + durationSec;
  return { startTime, underrun, newUtterance };
}

/**
 * Reset the playback cursor on interruption while preserving learned leadSec and underruns.
 */
export function resetScheduler(state: PlaybackSchedulerState, now: number): void {
  state.nextPlaybackTime = now;
  state.hasScheduled = false;
  state.cleanChunks = 0;
}

/**
 * Format scheduler telemetry for turnComplete diagnostic logs.
 */
export function describeScheduler(state: PlaybackSchedulerState): string {
  return `underruns=${state.underruns} leadMs=${Math.round(state.leadSec * 1000)}`;
}

/** 재생 큐에 남은 시간(ms). 에코 게이트가 turnComplete 뒤 마이크를 언제 열지 정할 때 쓴다. */
export function remainingPlayTimeMs(state: PlaybackSchedulerState, now: number): number {
  return Math.max(0, (state.nextPlaybackTime - now) * 1000);
}

/**
 * 24kHz 16-bit little-endian PCM 바이트를 Float32 샘플로 바꾼다.
 * 홀수 바이트 길이는 마지막 1바이트를 버린다(RangeError 없음). 2바이트 미만이면 빈 배열.
 */
export function pcm16leToFloat32(bytes: Uint8Array): Float32Array {
  const samples = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(samples);
  const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2);
  for (let i = 0; i < samples; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}
