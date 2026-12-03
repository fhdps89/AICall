import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Mp3Encoder } from '@breezystack/lamejs';

/**
 * 44.1kHz 모노 PCM → 192k CBR MP3(S3-1). `ffmpeg -ar 44100 -ac 1 -b:a 192k -codec:a libmp3lame`를 먼저 쓰고,
 * ffmpeg가 없거나 실패하면 `lamejs`의 `Mp3Encoder(1, 44100, 192)`로 대신한다(전달 자산 `lectureAudioEncode.ts`의 ffmpeg 탐색·lamejs 블록 루프를 이식).
 * 이미 만든 MP3를 다시 인코딩하지 않는다: 이 함수는 PCM만 받는다.
 */

const execFileP = promisify(execFile);

export const RECORDING_SAMPLE_RATE_HZ = 44_100;
export const RECORDING_MP3_KBPS = 192;
/** 한 번에 인코딩하는 표본 수(MPEG-1 Layer III 프레임). */
const LAME_BLOCK = 1152;
/** 이만큼 프레임을 넣을 때마다 이벤트 루프에 양보한다(64프레임 ≈ 1.7초 분량). */
export const LAME_YIELD_EVERY_FRAMES = 64;
const FFMPEG_TIMEOUT_MS = 120_000;

export type EncoderName = 'ffmpeg' | 'lamejs';

export interface EncoderAvailability {
  ffmpeg: boolean;
  lamejs: boolean;
}

export interface EncodeOptions {
  /** ffmpeg 경로를 정한다. null이면 ffmpeg를 쓰지 않는다. 없으면 `findFfmpeg()`. */
  ffmpegPath?: string | null;
}

export interface Mp3Result {
  buffer: Buffer;
  encoder: EncoderName;
}

let cachedFfmpeg: string | null | undefined;

export function resetFfmpegCache(): void {
  cachedFfmpeg = undefined;
}

export function findFfmpeg(): string | null {
  if (cachedFfmpeg !== undefined) return cachedFfmpeg;
  const fromEnv = process.env.FFMPEG_PATH?.trim();
  if (fromEnv) {
    cachedFfmpeg = fs.existsSync(fromEnv) ? fromEnv : null;
    return cachedFfmpeg;
  }
  try {
    const found = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    cachedFfmpeg = found || null;
  } catch {
    cachedFfmpeg = null;
  }
  return cachedFfmpeg;
}

/** 기동 검사용: 쓸 수 있는 인코더. lamejs는 순수 JS 의존성이라 불러오기만 확인한다. */
export function probeEncoders(): EncoderAvailability {
  return { ffmpeg: findFfmpeg() !== null, lamejs: typeof Mp3Encoder === 'function' };
}

function toInt16(pcm: Int16Array | Buffer): Int16Array {
  if (pcm instanceof Int16Array) return pcm;
  const usable = pcm.length - (pcm.length % 2);
  const copy = new Uint8Array(usable);
  copy.set(pcm.subarray(0, usable));
  return new Int16Array(copy.buffer, 0, usable / 2);
}

async function encodeWithFfmpeg(ffmpeg: string, samples: Int16Array): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecall-enc-'));
  const inPath = path.join(dir, 'in.pcm');
  const outPath = path.join(dir, 'out.mp3');
  try {
    fs.writeFileSync(inPath, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    await execFileP(
      ffmpeg,
      [
        '-y', '-loglevel', 'error',
        '-f', 's16le', '-ar', String(RECORDING_SAMPLE_RATE_HZ), '-ac', '1', '-i', inPath,
        '-ar', String(RECORDING_SAMPLE_RATE_HZ), '-ac', '1', '-b:a', `${RECORDING_MP3_KBPS}k`, '-codec:a', 'libmp3lame',
        outPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
    );
    const buffer = fs.readFileSync(outPath);
    if (buffer.length === 0) throw new Error('ffmpeg produced empty output');
    return buffer;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function encodeWithLame(samples: Int16Array): Promise<Buffer> {
  const encoder = new Mp3Encoder(1, RECORDING_SAMPLE_RATE_HZ, RECORDING_MP3_KBPS);
  const parts: Buffer[] = [];
  let frames = 0;
  for (let i = 0; i < samples.length; i += LAME_BLOCK) {
    const encoded = encoder.encodeBuffer(samples.subarray(i, i + LAME_BLOCK));
    if (encoded && encoded.length > 0) parts.push(Buffer.from(encoded));
    frames += 1;
    if (frames % LAME_YIELD_EVERY_FRAMES === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  const tail = encoder.flush();
  if (tail && tail.length > 0) parts.push(Buffer.from(tail));
  const out = Buffer.concat(parts);
  if (out.length === 0) throw new Error('MP3 encoding produced empty output');
  return out;
}

/** 44.1kHz 16-bit 모노 PCM을 192k CBR MP3로 만든다. */
export async function encodeMp3(pcm44k: Int16Array | Buffer, options: EncodeOptions = {}): Promise<Mp3Result> {
  const samples = toInt16(pcm44k);
  if (samples.length < 1) {
    throw new Error('Cannot encode empty PCM to MP3');
  }
  const ffmpeg = options.ffmpegPath === undefined ? findFfmpeg() : options.ffmpegPath;
  if (ffmpeg) {
    try {
      return { buffer: await encodeWithFfmpeg(ffmpeg, samples), encoder: 'ffmpeg' };
    } catch {
      // ffmpeg가 없거나 libmp3lame이 없으면 아래 lamejs로 대신한다.
    }
  }
  return { buffer: await encodeWithLame(samples), encoder: 'lamejs' };
}
