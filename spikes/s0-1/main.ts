import { execFile } from 'node:child_process';
import type { Server as HttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { GoogleGenAI, Modality, type Session } from '@google/genai';
import { cert, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { SystemClock, type Clock } from '../../server/adapters/clock.js';
import { GoogleDriveStore } from '../../server/adapters/drive/googleDriveStore.js';
import type { DriveState } from '../../server/adapters/drive/types.js';
import {
  assertRequiredSecretsOrExit,
  checkRequiredSecrets,
  REQUIRED_SECRETS_DRIVE,
  REQUIRED_SECRETS_S0_1,
} from '../../server/config/env.js';
import { requestWait } from '../../server/lib/requestTimeout.js';
import { createSpikeLogger, type SpikeLogger } from './logger.js';
import { GEMINI_API_KEY_ENV_NAMES, resolveGeminiApiKey, SPIKE_MODEL_IDS, TTS_SAMPLE_ENGLISH_TEXT } from './models.js';
import type { DriveSpikeDeps, SyntheticFileInfo } from '../s0-2/routes.js';
import { mapGeminiServerMessage } from '../s0-3/gemini-live-map.js';
import type { ConnectLiveFn, LiveRelayDeps } from '../s0-3/relay.js';
import {
  createSpikeServer,
  type ModelProbeItem,
  type ModelProbeResponse,
  type TtsSpeechRateSummary,
} from './server.js';

const execFileAsync = promisify(execFile);
const SAMPLE_RATE_HZ = 44100;
const ENCODE_DURATION_SEC = 360; // 6 minutes
const MP3_KBPS = 192;

function synthesizeSixMinMonoPcm(): Int16Array {
  const totalSamples = SAMPLE_RATE_HZ * ENCODE_DURATION_SEC;
  const pcm = new Int16Array(totalSamples);
  const freqHz = 440;
  const amplitude = 8192; // 0.25 full scale, zero clipping
  for (let i = 0; i < totalSamples; i += 1) {
    // Alternate 0.5s sine tone and 0.5s silence
    const halfSecIndex = Math.floor(i / (SAMPLE_RATE_HZ / 2));
    if (halfSecIndex % 2 === 0) {
      pcm[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE_HZ));
    }
  }
  return pcm;
}

async function detectFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version']);
    return true;
  } catch {
    return false;
  }
}

async function encodeWithFfmpeg(outPath: string): Promise<{ bytes: number }> {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const pcm = synthesizeSixMinMonoPcm();
  const tmpPcmPath = `${outPath}.pcm`;
  await fs.writeFile(tmpPcmPath, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      's16le',
      '-ar',
      String(SAMPLE_RATE_HZ),
      '-ac',
      '1',
      '-i',
      tmpPcmPath,
      '-ar',
      String(SAMPLE_RATE_HZ),
      '-ac',
      '1',
      '-b:a',
      `${MP3_KBPS}k`,
      '-codec:a',
      'libmp3lame',
      outPath,
    ]);
    const stat = await fs.stat(outPath);
    return { bytes: stat.size };
  } finally {
    await fs.rm(tmpPcmPath, { force: true });
  }
}

async function encodeWithLamejs(outPath: string): Promise<{ bytes: number }> {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const require = createRequire(import.meta.url);
  const lamejs = require('lamejs') as typeof import('lamejs');
  const encoder = new lamejs.Mp3Encoder(1, SAMPLE_RATE_HZ, MP3_KBPS);
  const pcm = synthesizeSixMinMonoPcm();
  const frameSize = 1152;
  const chunks: Buffer[] = [];
  for (let i = 0; i < pcm.length; i += frameSize) {
    const slice = pcm.subarray(i, i + frameSize);
    const encoded = encoder.encodeBuffer(slice);
    if (encoded.length > 0) {
      chunks.push(Buffer.from(encoded));
    }
  }
  const flushed = encoder.flush();
  if (flushed.length > 0) {
    chunks.push(Buffer.from(flushed));
  }
  const output = Buffer.concat(chunks);
  await fs.writeFile(outPath, output);
  return { bytes: output.length };
}

function buildSilentWavBase64(durationSec: number, sampleRateHz: number): string {
  const numSamples = Math.floor(durationSec * sampleRateHz);
  const dataBytes = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRateHz, 24);
  buffer.writeUInt32LE(sampleRateHz * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer.toString('base64');
}

function classifyModelError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; code?: unknown; name?: unknown };
    if (typeof rec.status === 'number') {
      return `HTTP_${rec.status}`;
    }
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.name === 'string' && rec.name.length > 0) {
      return rec.name;
    }
  }
  return 'MODEL_CALL_ERROR';
}

function createServerGoogleGenAI(apiKey: string): GoogleGenAI {
  // AIS Republish looks for the official server-side pattern
  // `new GoogleGenAI({ apiKey: process.env.API_KEY })` (or GEMINI_API_KEY).
  // Prefer the already-resolved key so ONCALL_V2_GEMINI_API_KEY stays first.
  const key = apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '';
  return new GoogleGenAI({ apiKey: key });
}

export function createModelProber(
  clock: Clock,
  createClient: (apiKey: string) => GoogleGenAI = createServerGoogleGenAI,
) {
  return async (apiKey: string): Promise<ModelProbeResponse> => {
    const ai = createClient(apiKey);
    const results: ModelProbeItem[] = [];
    let ttsSpeechRate: TtsSpeechRateSummary | null = null;

    // 1. Live model probe (single connect + close)
    {
      const startMs = clock.now().getTime();
      try {
        const session = await ai.live.connect({
          model: SPIKE_MODEL_IDS.live,
          callbacks: {
            onmessage: () => {
              // No-op for connection smoke probe
            },
          },
        });
        session.close();
        results.push({
          model_id: SPIKE_MODEL_IDS.live,
          ok: true,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: null,
        });
      } catch (err) {
        results.push({
          model_id: SPIKE_MODEL_IDS.live,
          ok: false,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: classifyModelError(err),
        });
      }
    }

    // 2. Transcribe model probe (0.5s silent WAV)
    {
      const startMs = clock.now().getTime();
      try {
        const silentWav = buildSilentWavBase64(0.5, 16000);
        await ai.models.generateContent({
          model: SPIKE_MODEL_IDS.transcribe,
          contents: [
            { text: 'Transcribe verbatim.' },
            { inlineData: { mimeType: 'audio/wav', data: silentWav } },
          ],
        });
        results.push({
          model_id: SPIKE_MODEL_IDS.transcribe,
          ok: true,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: null,
        });
      } catch (err) {
        results.push({
          model_id: SPIKE_MODEL_IDS.transcribe,
          ok: false,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: classifyModelError(err),
        });
      }
    }

    // 3. Flash LLM probe
    {
      const startMs = clock.now().getTime();
      try {
        await ai.models.generateContent({
          model: SPIKE_MODEL_IDS.flash,
          contents: 'Reply with OK.',
        });
        results.push({
          model_id: SPIKE_MODEL_IDS.flash,
          ok: true,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: null,
        });
      } catch (err) {
        results.push({
          model_id: SPIKE_MODEL_IDS.flash,
          ok: false,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: classifyModelError(err),
        });
      }
    }

    // 4. TTS Flex probe + reading speed factor
    {
      const startMs = clock.now().getTime();
      try {
        const res = await ai.models.generateContent({
          model: SPIKE_MODEL_IDS.ttsFlex,
          contents: TTS_SAMPLE_ENGLISH_TEXT,
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Kore' },
              },
            },
          },
        });
        const parts = res.candidates?.[0]?.content?.parts ?? [];
        let audioBytes = 0;
        for (const part of parts) {
          if (part.inlineData?.data) {
            audioBytes += Buffer.from(part.inlineData.data, 'base64').length;
          }
        }
        // Gemini TTS returns 24kHz 16-bit mono linear PCM (48,000 bytes/sec)
        const durationSec = audioBytes > 0 ? audioBytes / (24000 * 2) : 0;
        ttsSpeechRate = {
          chars: TTS_SAMPLE_ENGLISH_TEXT.length,
          duration_sec: durationSec,
          chars_per_sec: durationSec > 0 ? Number((TTS_SAMPLE_ENGLISH_TEXT.length / durationSec).toFixed(2)) : null,
        };
        results.push({
          model_id: SPIKE_MODEL_IDS.ttsFlex,
          ok: audioBytes > 0,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: audioBytes > 0 ? null : 'EMPTY_AUDIO',
        });
      } catch (err) {
        results.push({
          model_id: SPIKE_MODEL_IDS.ttsFlex,
          ok: false,
          latency_ms: Math.max(0, clock.now().getTime() - startMs),
          error_class: classifyModelError(err),
        });
      }
    }

    return { results, tts_speech_rate: ttsSpeechRate };
  };
}

function initFirebaseAdmin(logger: SpikeLogger) {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? '';
  let serviceAccount: ServiceAccount;
  try {
    serviceAccount = JSON.parse(rawJson) as ServiceAccount;
  } catch {
    logger.error('invalid_service_account_json');
    process.exit(1);
    throw new Error('unreachable');
  }

  const existingApp = getApps()[0];
  const app = existingApp ?? initializeApp({ credential: cert(serviceAccount) });
  const db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });
  return db;
}

function createDeterministicSyntheticFile(clock: Clock) {
  let counter = 0;
  return async (bytes: number): Promise<SyntheticFileInfo> => {
    counter += 1;
    const filePath = path.join(
      os.tmpdir(),
      `onecall-s0-2-synth-${clock.now().getTime()}-${counter}-${bytes}.mp3`,
    );
    const buf = Buffer.allocUnsafe(bytes);
    for (let i = 0; i < bytes; i += 1) {
      buf[i] = (i * 31 + 17) & 0xff;
    }
    const sha256 = createHash('sha256').update(buf).digest('hex');
    await fs.writeFile(filePath, buf);
    return { path: filePath, size: bytes, sha256 };
  };
}

function buildOptionalDriveSpikeDeps(
  db: Firestore,
  clock: Clock,
  logger: SpikeLogger,
  selfBaseUrl: string,
): DriveSpikeDeps | undefined {
  const missingDrive = checkRequiredSecrets(process.env, REQUIRED_SECRETS_DRIVE);
  if (missingDrive.length > 0) {
    logger.info('spike_drive_routes_disabled', { missing_secrets: missingDrive });
    return undefined;
  }

  const clientId = (process.env.ONCALL_V2_DRIVE_CLIENT_ID ?? '').trim();
  const clientSecret = (process.env.ONCALL_V2_DRIVE_CLIENT_SECRET ?? '').trim();
  const refreshToken = (process.env.ONCALL_V2_DRIVE_REFRESH_TOKEN ?? '').trim();
  const existingLecturesFolderId = process.env.ONCALL_V2_DRIVE_FOLDER_ID?.trim() || undefined;

  const driveStore = new GoogleDriveStore({
    clientId,
    clientSecret,
    refreshToken,
    fetch: globalThis.fetch,
    clock,
    readFile: (filePath) => fs.readFile(filePath),
    stat: (filePath) => fs.stat(filePath),
    sleep: async (ms) => {
      await requestWait(ms);
    },
  });

  logger.info('spike_drive_routes_enabled', {
    has_existing_folder_id: Boolean(existingLecturesFolderId),
  });

  return {
    driveStore,
    saveDriveState: async (state: DriveState) => {
      await db.collection('system_state').doc('drive').set({ ...state });
    },
    clock,
    makeSyntheticFile: createDeterministicSyntheticFile(clock),
    removeLocal: async (filePath) => {
      await fs.rm(filePath, { force: true });
    },
    existingLecturesFolderId,
    log: logger,
    internalSecret: process.env.ONCALL_V2_INTERNAL_SECRET ?? '',
    selfBaseUrl,
  };
}

export function buildGeminiConnectLive(
  apiKey: string,
  createClient: (apiKey: string) => GoogleGenAI = createServerGoogleGenAI,
): ConnectLiveFn {
  const ai = createClient(apiKey);
  return async (opts) => {
    let currentSession: Session | null = null;
    const session = await ai.live.connect({
      model: SPIKE_MODEL_IDS.live,
      config: {
        responseModalities: [Modality.AUDIO],
        sessionResumption: opts.resumeHandle ? { handle: opts.resumeHandle } : {},
        contextWindowCompression: {
          triggerTokens: '12000',
          slidingWindow: { targetTokens: '6000' },
        },
      },
      callbacks: {
        onmessage: (msg) => {
          mapGeminiServerMessage(msg, opts);
        },
        onerror: (err) => {
          opts.onError({ code: 'engine_error', detail: err.message || 'live_ws_error' });
        },
        onclose: () => {
          opts.onClose?.();
        },
      },
    });
    currentSession = session;
    return {
      sendAudio: (pcm16k) => {
        currentSession?.sendRealtimeInput({
          audio: {
            data: Buffer.from(pcm16k).toString('base64'),
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      },
      injectText: async (turn) => {
        currentSession?.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: turn.text }] }],
          turnComplete: true,
        });
      },
      close: () => {
        currentSession?.close();
        currentSession = null;
      },
    };
  };
}

function buildOptionalLiveRelayDeps(
  clock: Clock,
  logger: SpikeLogger,
): LiveRelayDeps | undefined {
  const resolvedKey = resolveGeminiApiKey(process.env);
  if (!resolvedKey) {
    logger.info('spike_live_relay_disabled', { missing_secrets: [...GEMINI_API_KEY_ENV_NAMES] });
    return undefined;
  }
  const apiKey = resolvedKey.apiKey;
  logger.info('spike_live_relay_enabled', { key_env_name: resolvedKey.envName });
  return {
    connectLive: buildGeminiConnectLive(apiKey),
    clock,
    logger,
    internalSecret: process.env.ONCALL_V2_INTERNAL_SECRET ?? '',
  };
}

export interface StartSpikeServerOptions {
  publicIndexPath?: string;
  listen?: boolean;
}

export async function startSpikeServer(
  options: StartSpikeServerOptions = {},
): Promise<{ port: number; server: HttpServer }> {
  const clock = new SystemClock();
  const logger = createSpikeLogger(clock);

  assertRequiredSecretsOrExit(
    process.env,
    REQUIRED_SECRETS_S0_1,
    (code) => process.exit(code),
    (message) => logger.error('startup_missing_secrets', { message }),
  );

  const port = Number(process.env.PORT ?? 8080);
  const selfBaseUrl = `http://127.0.0.1:${port}`;
  const db = initFirebaseAdmin(logger);
  const ffmpegAvailable = await detectFfmpeg();
  const outputDir = path.join(os.tmpdir(), 'onecall-s0-1');
  const driveSpike = buildOptionalDriveSpikeDeps(db, clock, logger, selfBaseUrl);
  const liveRelay = buildOptionalLiveRelayDeps(clock, logger);

  const { server } = createSpikeServer({
    env: process.env,
    clock,
    logger,
    detectFfmpeg,
    outputDir,
    db,
    encoders: {
      encodeFfmpeg: ffmpegAvailable ? encodeWithFfmpeg : null,
      encodeLamejs: encodeWithLamejs,
    },
    probeModels: createModelProber(clock),
    driveSpike,
    liveRelay,
    publicIndexPath: options.publicIndexPath,
  });

  if (options.listen === false) {
    return { port, server };
  }

  await new Promise<void>((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      logger.info('spike_server_listening', { port });
      resolve();
    });
  });
  return { port, server };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  void startSpikeServer();
}
