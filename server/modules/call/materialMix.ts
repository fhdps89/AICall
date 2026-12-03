import { createHash } from 'node:crypto';
import { encodeMp3, RECORDING_SAMPLE_RATE_HZ, type EncodeOptions } from '../../lib/audio/encodeMp3.js';
import { coalesceSegments, mixTracks, pcmDurationMs, placeFrames, type PcmSegment } from '../../lib/audio/mixTracks.js';
import { AI_SAMPLE_RATE_HZ, USER_SAMPLE_RATE_HZ, type LoadedMaterial, type RecordingCache } from './audioBuffer.js';

/** 병합된 사용자 프레임을 한 줄로 이은 PCM과, 그 안의 위치(ms)를 통화 시각(`started_at` 기준 ms)으로 되돌리는 표. */
export interface UserTimeline {
  /** 섞기 전 사용자 PCM(16kHz, 서버 버퍼 + IndexedDB 병합본). VERBATIM STT의 유일한 입력이다. AI 프레임은 들어 있지 않다. */
  pcm: Buffer;
  runs: Array<{ posMs: number; startMs: number; durationMs: number }>;
}

function toInt16(buffer: Buffer): Int16Array {
  const usable = buffer.length - (buffer.length % 2);
  const copy = new Uint8Array(usable);
  copy.set(buffer.subarray(0, usable));
  return new Int16Array(copy.buffer, 0, usable / 2);
}

function startedAtMs(material: LoadedMaterial): number {
  if (material.meta) return material.meta.started_at_ms;
  const firstUser = material.userFrames.find((frame) => frame.recvMs !== null)?.recvMs ?? null;
  const firstAi = material.aiSegments[0]?.recvMs ?? null;
  return Math.min(firstUser ?? Number.POSITIVE_INFINITY, firstAi ?? Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER);
}

export function buildUserTimeline(material: LoadedMaterial): UserTimeline {
  const t0 = startedAtMs(material);
  const frames = material.userFrames.map((frame) => ({
    recvMs: frame.recvMs === null ? null : frame.recvMs - t0,
    durationMs: pcmDurationMs(Math.floor(frame.pcm.length / 2), USER_SAMPLE_RATE_HZ),
  }));
  const placed = placeFrames(frames);
  const runs: UserTimeline['runs'] = [];
  let posMs = 0;
  placed.forEach((frame) => {
    const last = runs[runs.length - 1];
    if (last && Math.abs(frame.startMs - (last.startMs + last.durationMs)) <= 1) {
      last.durationMs += frame.durationMs;
    } else {
      runs.push({ posMs, startMs: frame.startMs, durationMs: frame.durationMs });
    }
    posMs += frame.durationMs;
  });
  return { pcm: Buffer.concat(material.userFrames.map((frame) => frame.pcm)), runs };
}

/** 사용자 PCM 안의 위치(ms)를 통화 시각(ms)으로. */
export function userPosToCallMs(timeline: UserTimeline, posMs: number): number {
  for (let i = timeline.runs.length - 1; i >= 0; i -= 1) {
    const run = timeline.runs[i] as UserTimeline['runs'][number];
    if (posMs >= run.posMs) return run.startMs + (posMs - run.posMs);
  }
  return Math.max(0, posMs);
}

export interface BuiltRecording {
  mp3: Buffer;
  info: RecordingCache;
  encoder: 'ffmpeg' | 'lamejs';
}

/** 서버 버퍼가 있으면 `mixed`, IndexedDB 조각만이면 `user_only`. 둘 다 비어 있으면 null. */
export async function buildRecording(material: LoadedMaterial, options: EncodeOptions = {}): Promise<BuiltRecording | null> {
  if (material.userFrames.length === 0 && material.aiSegments.length === 0) return null;
  const t0 = startedAtMs(material);
  const tracks: RecordingCache['tracks'] = material.hasServerBuffer ? 'mixed' : 'user_only';

  const userPlaced = placeFrames(
    material.userFrames.map((frame) => ({
      recvMs: frame.recvMs === null ? null : frame.recvMs - t0,
      durationMs: pcmDurationMs(Math.floor(frame.pcm.length / 2), USER_SAMPLE_RATE_HZ),
    })),
  );
  const userSegments: PcmSegment[] = coalesceSegments(
    material.userFrames.map((frame, index) => ({
      startMs: (userPlaced[index] as { startMs: number }).startMs,
      pcm: toInt16(frame.pcm),
      sampleRate: USER_SAMPLE_RATE_HZ,
    })),
  );
  const aiPlaced = placeFrames(
    material.aiSegments.map((segment) => ({
      recvMs: segment.recvMs - t0,
      durationMs: pcmDurationMs(Math.floor(segment.pcm.length / 2), AI_SAMPLE_RATE_HZ),
    })),
  );
  const aiSegments: PcmSegment[] = coalesceSegments(
    material.aiSegments.map((segment, index) => ({
      startMs: (aiPlaced[index] as { startMs: number }).startMs,
      pcm: toInt16(segment.pcm),
      sampleRate: AI_SAMPLE_RATE_HZ,
    })),
  );

  const mix = mixTracks(userSegments, aiSegments);
  if (mix.samples.length === 0) return null;
  const encoded = await encodeMp3(mix.samples, options);
  return {
    mp3: encoded.buffer,
    encoder: encoded.encoder,
    info: {
      bytes: encoded.buffer.length,
      sha256: createHash('sha256').update(encoded.buffer).digest('hex'),
      duration_sec: mix.samples.length / RECORDING_SAMPLE_RATE_HZ,
      tracks,
    },
  };
}
