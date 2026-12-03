import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Timestamp } from 'firebase-admin/firestore';
import type { CallSession } from '../../shared/types/entities.js';
import type { LiveEntry } from '../../server/modules/call/audioBuffer.js';
import { newUlid } from '../../server/lib/ulid.js';
import { seedCall } from './callFixtures.js';
import type { TestEnv } from './createTestEnv.js';

/** 모든 표본이 같은 값인 16-bit PCM(바이트 길이 = ms × rate × 2 / 1000). */
export function constantPcm(rate: number, ms: number, value: number): Buffer {
  const samples = Math.round((rate * ms) / 1000);
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) out.writeInt16LE(value, i * 2);
  return out;
}

/** 무음 속에 `pulseMs` 길이 구형파 펄스 하나(시작 `pulseAtMs`)가 있는 PCM. */
export function pulsePcm(rate: number, totalMs: number, pulseAtMs: number, pulseMs: number, amplitude: number): Buffer {
  const total = Math.round((rate * totalMs) / 1000);
  const out = Buffer.alloc(total * 2);
  const from = Math.round((rate * pulseAtMs) / 1000);
  const to = Math.min(total, from + Math.round((rate * pulseMs) / 1000));
  for (let i = from; i < to; i += 1) out.writeInt16LE(amplitude, i * 2);
  return out;
}

export interface SeededFrame {
  seq: number;
  /** `started_at` 기준 ms. */
  atMs: number;
  pcm: Buffer;
}

export interface SeedBufferOptions {
  userFrames?: SeededFrame[];
  aiSegments?: Array<{ atMs: number; pcm: Buffer }>;
  live?: LiveEntry[];
  /** live 시작이 started_at보다 늦은 만큼(ms). 기본 0. */
  liveShiftMs?: number;
}

/** 서버 PCM 임시 버퍼에 통화 자료를 직접 넣는다(실제 통화가 쓰는 것과 같은 `CallAudioBuffer` 경로). */
export async function seedBuffer(env: TestEnv, call: CallSession, options: SeedBufferOptions = {}): Promise<void> {
  const buffer = env.audio.forCall(call.call_id);
  const startedMs = call.started_at.toMillis();
  await buffer.writeMeta({ started_at_ms: startedMs, live_start_ms: startedMs + (options.liveShiftMs ?? 0) });
  for (const frame of options.userFrames ?? []) buffer.appendUser(frame.seq, frame.pcm, startedMs + frame.atMs);
  for (const segment of options.aiSegments ?? []) buffer.appendAi(segment.pcm, startedMs + segment.atMs);
  for (const entry of options.live ?? []) buffer.appendLive(entry);
  await buffer.flush();
}

/** 정상 종료된(`ended`, user_hangup) 통화를 만들고 사용자 20프레임(2초) + AI 1초를 버퍼에 넣는다. */
export async function seedEndedCallWithAudio(
  env: TestEnv,
  uid: string,
  overrides: Partial<CallSession> = {},
  audio: SeedBufferOptions = {},
): Promise<CallSession> {
  const startedAt = Timestamp.fromDate(env.clock.now());
  const call = await seedCall(env, uid, {
    call_id: newUlid(env.clock),
    status: 'ended',
    end_reason: 'user_hangup',
    started_at: startedAt,
    ended_at: Timestamp.fromMillis(startedAt.toMillis() + 200_000),
    duration_sec: 200,
    ...overrides,
  });
  await seedBuffer(env, call, {
    userFrames: Array.from({ length: 20 }, (_, i) => ({ seq: i, atMs: 1000 + i * 100, pcm: constantPcm(16_000, 100, 1000 + i) })),
    aiSegments: [{ atMs: 3500, pcm: constantPcm(24_000, 1000, 7777) }],
    ...audio,
  });
  return call;
}

export interface Mp3Probe {
  codec: string;
  sampleRate: number;
  channels: number;
  bitRate: number;
  durationSec: number;
}

/** `ffprobe`로 mp3를 읽는다(ffprobe 필요). */
export function probeMp3(mp3: Buffer): Mp3Probe {
  const dir = mkdtempSync(path.join(tmpdir(), 'onecall-probe-'));
  try {
    const file = path.join(dir, 'a.mp3');
    writeFileSync(file, mp3);
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels,bit_rate:format=duration', '-of', 'json', file],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out) as { streams: Array<Record<string, string>>; format: { duration: string } };
    const stream = parsed.streams[0] as Record<string, string>;
    return {
      codec: stream.codec_name as string,
      sampleRate: Number(stream.sample_rate),
      channels: Number(stream.channels),
      bitRate: Number(stream.bit_rate),
      durationSec: Number(parsed.format.duration),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 복기 커밋(전사 문서를 만드는 트랜잭션)만 실패시킨다. 다른 트랜잭션은 그대로 지나간다.
 * 트랜잭션 본문을 쓰기 없이 한 번 돌려 전사 문서를 만들려는지 확인한 뒤, 그렇다면 던진다.
 */
export function breakReviewCommit(env: TestEnv): { restore(): void; readonly failures: number } {
  const original = env.store.runTransaction.bind(env.store);
  const state = { failures: 0 };
  env.store.runTransaction = (async (fn: Parameters<typeof original>[0]) => {
    const wroteTranscript = await original(async (tx) => {
      let wrote = false;
      await fn({
        ...tx,
        create: (path: string) => {
          if (path.endsWith('/transcript/main')) wrote = true;
        },
        set: () => undefined,
        update: () => undefined,
        get: (path: string) => tx.get(path),
        countWhere: tx.countWhere,
      } as never);
      return wrote;
    });
    if (wroteTranscript) {
      state.failures += 1;
      throw new Error('simulated commit failure');
    }
    return original(fn);
  }) as typeof env.store.runTransaction;
  return {
    restore() {
      env.store.runTransaction = original as typeof env.store.runTransaction;
    },
    get failures() {
      return state.failures;
    },
  };
}
