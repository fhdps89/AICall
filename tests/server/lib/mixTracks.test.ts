import { describe, expect, it } from 'vitest';
import { coalesceSegments, MIX_PEAK_LIMIT, MIX_SAMPLE_RATE_HZ, mixTracks, pcmDurationMs, placeFrames, type PcmSegment } from '../../../server/lib/audio/mixTracks.js';
import { buildRecording } from '../../../server/modules/call/materialMix.js';
import type { LoadedMaterial } from '../../../server/modules/call/audioBuffer.js';
import { constantPcm, probeMp3, pulsePcm } from '../../helpers/audioFixtures.js';

function int16(buffer: Buffer): Int16Array {
  const copy = new Uint8Array(buffer.length);
  copy.set(buffer);
  return new Int16Array(copy.buffer);
}

function peakOf(samples: Int16Array): number {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
}

/** 절댓값이 threshold를 처음 넘는 표본의 시각(ms). */
function firstOnsetMs(samples: Int16Array, threshold: number, fromMs = 0): number | null {
  for (let i = Math.round((fromMs / 1000) * MIX_SAMPLE_RATE_HZ); i < samples.length; i += 1) {
    if (Math.abs(samples[i] as number) >= threshold) return (i / MIX_SAMPLE_RATE_HZ) * 1000;
  }
  return null;
}

describe('acceptance 11: mixTracks puts user 16kHz and AI 24kHz on one 44.1kHz mono track by time', () => {
  it('keeps the time pulses of both sources within 0.2s of where they were spoken, with zero clipping', () => {
    // 사용자 16kHz: 4초 중 1.0초에 펄스(진폭 0.25). AI 24kHz: 3초 중 0.5초에 펄스(진폭 0.3), AI는 통화 3.0초에 시작.
    const user: PcmSegment = { startMs: 0, pcm: int16(pulsePcm(16_000, 4000, 1000, 100, 8000)), sampleRate: 16_000 };
    const ai: PcmSegment = { startMs: 3000, pcm: int16(pulsePcm(24_000, 3000, 500, 100, 10_000)), sampleRate: 24_000 };
    const mix = mixTracks([user], [ai]);
    expect(mix.durationMs).toBeCloseTo(6000, -1);
    expect(mix.samples.length).toBe(Math.round(6 * MIX_SAMPLE_RATE_HZ));
    const userOnset = firstOnsetMs(mix.samples, 4000, 0) as number;
    const aiOnset = firstOnsetMs(mix.samples, 5000, 2500) as number;
    expect(Math.abs(userOnset - 1000)).toBeLessThanOrEqual(200);
    expect(Math.abs(aiOnset - 3500)).toBeLessThanOrEqual(200);
    expect(peakOf(mix.samples)).toBeLessThan(32767);
    expect(mix.scale).toBe(1);
  });

  it('scales the whole mix down when simultaneous speech would exceed 0.98 of full scale (no clipped samples)', () => {
    const loud = (rate: number): PcmSegment => ({ startMs: 0, pcm: int16(constantPcm(rate, 1000, 30_000)), sampleRate: rate });
    const mix = mixTracks([loud(16_000)], [loud(24_000)]);
    expect(mix.peakBefore).toBeGreaterThan(1.5);
    expect(mix.scale).toBeCloseTo(MIX_PEAK_LIMIT / mix.peakBefore, 6);
    const peak = peakOf(mix.samples);
    expect(peak).toBeLessThanOrEqual(Math.round(MIX_PEAK_LIMIT * 32768) + 1);
    expect(peak).toBeLessThan(32767);
  });

  it('places frames so real-time audio never overlaps itself (burst arrivals queue up) and unknown arrival times follow the previous frame', () => {
    const placed = placeFrames([
      { recvMs: 1000, durationMs: 500 },
      { recvMs: 1000, durationMs: 500 },
      { recvMs: null, durationMs: 100 },
      { recvMs: 5000, durationMs: 100 },
    ]);
    expect(placed.map((frame) => frame.startMs)).toEqual([1000, 1500, 2000, 5000]);
  });

  it('coalesces touching segments into one run and keeps gaps', () => {
    const piece = (startMs: number): PcmSegment => ({ startMs, pcm: new Int16Array(1600), sampleRate: 16_000 });
    const runs = coalesceSegments([piece(0), piece(100), piece(200), piece(1000)]);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.pcm.length).toBe(4800);
    expect(pcmDurationMs(runs[0]?.pcm.length ?? 0, 16_000)).toBe(300);
    expect(runs[1]?.startMs).toBe(1000);
  });

  it('builds one 44.1kHz mono 192k mp3 from loaded material (mixed when the server buffer exists, user_only otherwise)', async () => {
    const material: LoadedMaterial = {
      userFrames: Array.from({ length: 10 }, (_, i) => ({ seq: i, recvMs: 1000 + i * 100, pcm: constantPcm(16_000, 100, 2000) })),
      aiSegments: [{ recvMs: 2500, pcm: constantPcm(24_000, 500, 3000) }],
      live: [],
      meta: { started_at_ms: 0, live_start_ms: 0 },
      hasServerBuffer: true,
      chunkFrames: 0,
    };
    const mixed = await buildRecording(material);
    expect(mixed?.info.tracks).toBe('mixed');
    const probe = probeMp3((mixed as NonNullable<typeof mixed>).mp3);
    expect(probe).toMatchObject({ codec: 'mp3', sampleRate: 44_100, channels: 1 });
    expect(Math.abs(probe.durationSec - 3)).toBeLessThan(0.3);

    const userOnly = await buildRecording({ ...material, aiSegments: [], hasServerBuffer: false, chunkFrames: 10 });
    expect(userOnly?.info.tracks).toBe('user_only');
    expect(await buildRecording({ ...material, userFrames: [], aiSegments: [] })).toBeNull();
  });
});
