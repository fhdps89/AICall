import { describe, expect, it } from 'vitest';
import { encodeMp3, findFfmpeg, probeEncoders, resetFfmpegCache } from '../../../server/lib/audio/encodeMp3.js';
import { assertEncoderAvailableOrExit } from '../../../server/config/env.js';
import { probeMp3 } from '../../helpers/audioFixtures.js';

function tone(seconds: number): Int16Array {
  const samples = new Int16Array(Math.round(44_100 * seconds));
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 44_100));
  return samples;
}

describe('acceptance 5 (format): the recording mp3 is 44.1kHz mono 192k CBR', () => {
  it('ffmpeg path (when ffmpeg is installed): ffprobe reports mp3, 44100 Hz, 1 channel, 192 kbps', async () => {
    resetFfmpegCache();
    expect(findFfmpeg(), 'ffmpeg must be installed to run this test').not.toBeNull();
    const out = await encodeMp3(tone(3));
    expect(out.encoder).toBe('ffmpeg');
    const probe = probeMp3(out.buffer);
    expect(probe).toMatchObject({ codec: 'mp3', sampleRate: 44_100, channels: 1 });
    expect(probe.bitRate).toBe(192_000);
    expect(Math.abs(probe.durationSec - 3)).toBeLessThan(0.2);
  });

  it('lamejs path (only one encoder available: no ffmpeg) gives the same format', async () => {
    const out = await encodeMp3(tone(3), { ffmpegPath: null });
    expect(out.encoder).toBe('lamejs');
    const probe = probeMp3(out.buffer);
    expect(probe).toMatchObject({ codec: 'mp3', sampleRate: 44_100, channels: 1 });
    expect(probe.bitRate).toBe(192_000);
    expect(Math.abs(probe.durationSec - 3)).toBeLessThan(0.2);
  });

  it('falls back to lamejs when ffmpeg is configured but broken, and rejects empty input', async () => {
    const out = await encodeMp3(tone(1), { ffmpegPath: '/no/such/ffmpeg' });
    expect(out.encoder).toBe('lamejs');
    await expect(encodeMp3(new Int16Array(0))).rejects.toThrow();
  });

  it('FFMPEG_PATH pointing at a missing file disables ffmpeg discovery', () => {
    const previous = process.env.FFMPEG_PATH;
    process.env.FFMPEG_PATH = '/no/such/ffmpeg';
    resetFfmpegCache();
    try {
      expect(findFfmpeg()).toBeNull();
      expect(probeEncoders()).toEqual({ ffmpeg: false, lamejs: true });
    } finally {
      if (previous === undefined) delete process.env.FFMPEG_PATH;
      else process.env.FFMPEG_PATH = previous;
      resetFfmpegCache();
    }
  });
});

describe('startup guard: the server refuses to start with no mp3 encoder at all', () => {
  it('exits 1 only when both ffmpeg and lamejs are missing', () => {
    const run = (availability: { ffmpeg: boolean; lamejs: boolean }): { code: number | null; messages: string[] } => {
      let code: number | null = null;
      const messages: string[] = [];
      assertEncoderAvailableOrExit(availability, (c) => (code = c), (m) => messages.push(m));
      return { code, messages };
    };
    expect(run({ ffmpeg: false, lamejs: false }).code).toBe(1);
    expect(run({ ffmpeg: true, lamejs: false }).code).toBeNull();
    expect(run({ ffmpeg: false, lamejs: true }).code).toBeNull();
    expect(run({ ffmpeg: true, lamejs: true }).messages).toEqual([]);
  });
});

describe('S4-1 lecture audio uses the same encoder chain', () => {
  it('without ffmpeg the lecture mp3 still comes out 44.1kHz mono 192k (lamejs)', async () => {
    const { buildLectureAudio } = await import('../../../server/modules/lecture/lengthFit.js');
    const pcm = new Int16Array(24_000 * 2);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.round(5000 * Math.sin((2 * Math.PI * 300 * i) / 24_000));
    const audio = await buildLectureAudio([{ pcm, durationSec: 2 }], 0, { ffmpegPath: null });
    expect(audio.encoder).toBe('lamejs');
    expect(probeMp3(audio.mp3)).toMatchObject({ codec: 'mp3', sampleRate: 44_100, channels: 1, bitRate: 192_000 });
  });
});
