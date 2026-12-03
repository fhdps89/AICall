import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs/promises';
import http, { type IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Clock } from '../../server/adapters/clock.js';
import {
  checkRequiredSecrets,
  REQUIRED_SECRETS_S0_1,
  type EnvMap,
} from '../../server/config/env.js';
import { safeSecretEqual } from '../../server/lib/crypto.js';
import type { SpikeLogger } from './logger.js';
import { GEMINI_API_KEY_ENV_NAMES, resolveGeminiApiKey, SPIKE_MODEL_IDS } from './models.js';
import { registerDriveSpikeRoutes, type DriveSpikeDeps } from '../s0-2/routes.js';
import {
  attachLiveRelayWs,
  createLiveRelayController,
  LIVE_RELAY_WS_PATH,
  registerLiveRelayReportRoute,
  type LiveRelayController,
  type LiveRelayDeps,
} from '../s0-3/relay.js';

// [제안] S0-1 스파이크 전용 컬렉션. 본 앱 컬렉션과 분리한다.
export const SPIKE_FIRESTORE_COLLECTION = 'spike_s0';

const NON_SECRET_INSTANCE_ENV_NAMES = [
  'K_SERVICE',
  'K_REVISION',
  'K_CONFIGURATION',
  'HOSTNAME',
  'CLOUD_RUN_JOB',
  'PORT',
] as const;

export interface FirestoreWriteRoundtripResult {
  collection: string;
  doc_id: string;
  wrote: boolean;
  read_matched: boolean;
  deleted: boolean;
  latency_ms: number;
}

export interface EncodeArtifactResult {
  encoder: 'ffmpeg' | 'lamejs';
  ok: boolean;
  duration_ms: number;
  bytes: number;
  error_class: string | null;
}

export interface ModelProbeItem {
  model_id: string;
  ok: boolean;
  latency_ms: number;
  error_class: string | null;
}

export interface TtsSpeechRateSummary {
  chars: number;
  duration_sec: number;
  chars_per_sec: number | null;
}

export interface ModelProbeResponse {
  results: ModelProbeItem[];
  tts_speech_rate: TtsSpeechRateSummary | null;
}

export interface SpikeFirestoreDocRef {
  set(data: Record<string, unknown>): Promise<unknown>;
  get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
  update?(data: Record<string, unknown>): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface SpikeFirestoreCollectionRef {
  doc(id: string): SpikeFirestoreDocRef;
}

export interface SpikeFirestoreDb {
  collection(name: string): SpikeFirestoreCollectionRef;
}

export interface SpikeDeps {
  env: EnvMap;
  clock: Clock;
  logger: SpikeLogger;
  detectFfmpeg: () => Promise<boolean>;
  db?: SpikeFirestoreDb;
  runFirestoreRoundtrip?: (collection: string, now: Date) => Promise<FirestoreWriteRoundtripResult>;
  encoders: {
    encodeFfmpeg: ((outPath: string) => Promise<{ bytes: number }>) | null;
    encodeLamejs: ((outPath: string) => Promise<{ bytes: number }>) | null;
  };
  probeModels: (apiKey: string) => Promise<ModelProbeResponse>;
  readOutputFile?: (outPath: string) => Promise<Buffer | null>;
  outputDir?: string;
  readMountInfo?: () => Promise<string | null>;
  cwd?: string;
  driveSpike?: DriveSpikeDeps;
  liveRelay?: LiveRelayDeps;
  publicIndexPath?: string;
}

export function createFirestoreWriteRoundtrip(
  db: SpikeFirestoreDb,
  clock: Clock,
): (collection: string, now: Date) => Promise<FirestoreWriteRoundtripResult> {
  return async (collection: string, now: Date): Promise<FirestoreWriteRoundtripResult> => {
    const startMs = clock.now().getTime();
    const docId = `probe_${now.getTime()}`;
    const docRef = db.collection(collection).doc(docId);
    let wrote = false;
    let readMatched = false;
    let deleted = false;
    try {
      await docRef.set({ probe: true, created_at_ms: now.getTime() });
      wrote = true;
      const snap = await docRef.get();
      readMatched = snap.exists && snap.data()?.probe === true;
    } finally {
      if (wrote) {
        await docRef.delete();
        deleted = true;
      }
    }
    return {
      collection,
      doc_id: docId,
      wrote,
      read_matched: readMatched,
      deleted,
      latency_ms: Math.max(0, clock.now().getTime() - startMs),
    };
  };
}

function classifyError(err: unknown): string {
  if (err && typeof err === 'object') {
    const record = err as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof record.code === 'string' && record.code.length > 0) {
      return record.code;
    }
    if (typeof record.status === 'number') {
      return `HTTP_${record.status}`;
    }
    if (typeof record.name === 'string' && record.name.length > 0) {
      return record.name;
    }
  }
  return 'UNKNOWN_ERROR';
}

/**
 * Extracts the filesystem type matching cwd from Linux /proc/self/mountinfo content.
 */
export function parseMountInfoFsType(mountinfo: string | null, cwd: string): string | null {
  if (!mountinfo) {
    return null;
  }
  const normalizedCwd = path.posix.resolve(cwd);
  let bestMountLen = -1;
  let bestFsType: string | null = null;

  for (const line of mountinfo.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const sepIndex = line.indexOf(' - ');
    if (sepIndex === -1) {
      continue;
    }
    const leftFields = line.slice(0, sepIndex).split(' ');
    const rightFields = line.slice(sepIndex + 3).trim().split(' ');
    const mountPoint = leftFields[4];
    const fsType = rightFields[0];
    if (!mountPoint || !fsType) {
      continue;
    }
    const matches =
      mountPoint === '/' ||
      normalizedCwd === mountPoint ||
      normalizedCwd.startsWith(`${mountPoint}/`);
    if (matches && mountPoint.length > bestMountLen) {
      bestMountLen = mountPoint.length;
      bestFsType = fsType;
    }
  }
  return bestFsType;
}

async function defaultReadMountInfo(): Promise<string | null> {
  try {
    return await fs.readFile('/proc/self/mountinfo', 'utf8');
  } catch {
    return null;
  }
}

async function defaultReadOutputFile(outPath: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(outPath);
  } catch {
    return null;
  }
}

function encodeOutputFilename(enc: 'ffmpeg' | 'lamejs'): string {
  return enc === 'ffmpeg' ? 'spike-ffmpeg.mp3' : 'spike-lamejs.mp3';
}

export function createSpikeApp(
  deps: SpikeDeps,
  liveRelayController?: LiveRelayController | null,
): Express {
  const app = express();
  const startedAtMs = deps.clock.now().getTime();
  const outputDir = deps.outputDir ?? path.join(os.tmpdir(), 'onecall-s0-1');
  const readMountInfo = deps.readMountInfo ?? defaultReadMountInfo;
  const readOutputFile = deps.readOutputFile ?? defaultReadOutputFile;
  const cwd = deps.cwd ?? process.cwd();

  if (deps.publicIndexPath) {
    const indexPath = deps.publicIndexPath;
    const sendPublicIndex = async (req: Request, res: Response): Promise<void> => {
      try {
        const html = await fs.readFile(indexPath);
        res.status(200);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', String(html.byteLength));
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(html);
      } catch {
        res.status(404).end();
      }
    };
    app.get('/', (req, res, next) => {
      void sendPublicIndex(req, res).catch(next);
    });
    app.get('/index.html', (req, res, next) => {
      void sendPublicIndex(req, res).catch(next);
    });
    app.head('/', (req, res, next) => {
      void sendPublicIndex(req, res).catch(next);
    });
    app.head('/index.html', (req, res, next) => {
      void sendPublicIndex(req, res).catch(next);
    });
  }

  app.use((req: Request, res: Response, next: NextFunction) => {
    const expectedSecret = deps.env.ONCALL_V2_INTERNAL_SECRET ?? '';
    const providedSecret = req.header('x-internal-secret');
    if (!safeSecretEqual(providedSecret, expectedSecret)) {
      deps.logger.warn('spike_auth_rejected', { method: req.method, path: req.path });
      res.status(404).end();
      return;
    }
    next();
  });

  app.get('/internal/spike/platform', async (_req: Request, res: Response) => {
    try {
      const mountinfo = await readMountInfo();
      const fsType = parseMountInfoFsType(mountinfo, cwd);
      const ffmpegAvailable = await deps.detectFfmpeg();

      const instanceEnv: Record<string, string> = {};
      for (const name of NON_SECRET_INSTANCE_ENV_NAMES) {
        const val = deps.env[name];
        if (typeof val === 'string' && val.length > 0) {
          instanceEnv[name] = val;
        }
      }

      const missingRequired = checkRequiredSecrets(deps.env, REQUIRED_SECRETS_S0_1);
      const secretsPresent: Record<string, boolean> = {};
      for (const name of REQUIRED_SECRETS_S0_1) {
        secretsPresent[name] = !missingRequired.includes(name);
      }
      for (const name of GEMINI_API_KEY_ENV_NAMES) {
        secretsPresent[name] = checkRequiredSecrets(deps.env, [name]).length === 0;
      }

      const uptimeMs = Math.max(0, deps.clock.now().getTime() - startedAtMs);
      deps.logger.info('spike_platform_ok', { fs_type: fsType, ffmpeg_available: ffmpegAvailable });

      res.status(200).json({
        cwd,
        fs_type: fsType,
        instance: instanceEnv,
        uptime_ms: uptimeMs,
        node_version: process.version,
        ffmpeg_available: ffmpegAvailable,
        secrets_present: secretsPresent,
      });
    } catch (err) {
      const errorClass = classifyError(err);
      deps.logger.error('spike_platform_failed', { error_class: errorClass });
      res.status(500).json({ ok: false, error_class: errorClass });
    }
  });

  app.post('/internal/spike/firestore-write', async (_req: Request, res: Response) => {
    try {
      const roundtrip =
        deps.runFirestoreRoundtrip ??
        (deps.db ? createFirestoreWriteRoundtrip(deps.db, deps.clock) : null);
      if (!roundtrip) {
        throw Object.assign(new Error('Firestore roundtrip not configured'), {
          code: 'FIRESTORE_UNCONFIGURED',
        });
      }
      const result = await roundtrip(SPIKE_FIRESTORE_COLLECTION, deps.clock.now());
      const ok = result.wrote && result.read_matched && result.deleted;
      const line = `ADMIN_WRITE_${ok ? 'OK' : 'FAIL'} collection=${result.collection} doc=${result.doc_id} latency_ms=${result.latency_ms}`;
      deps.logger.info('spike_firestore_write', { ok, collection: result.collection, latency_ms: result.latency_ms });
      res.status(200).json({ ok, line, ...result });
    } catch (err) {
      const errorClass = classifyError(err);
      deps.logger.error('spike_firestore_write_failed', { error_class: errorClass });
      res.status(500).json({
        ok: false,
        line: `ADMIN_WRITE_FAIL error_class=${errorClass}`,
        error_class: errorClass,
      });
    }
  });

  app.post('/internal/spike/encode', async (_req: Request, res: Response) => {
    const runEncoder = async (
      encoder: 'ffmpeg' | 'lamejs',
      runner: ((outPath: string) => Promise<{ bytes: number }>) | null,
    ): Promise<EncodeArtifactResult> => {
      if (!runner) {
        return {
          encoder,
          ok: false,
          duration_ms: 0,
          bytes: 0,
          error_class: 'ENCODER_UNAVAILABLE',
        };
      }
      const startMs = deps.clock.now().getTime();
      const outPath = path.join(outputDir, encodeOutputFilename(encoder));
      try {
        const { bytes } = await runner(outPath);
        const durationMs = Math.max(0, deps.clock.now().getTime() - startMs);
        return {
          encoder,
          ok: true,
          duration_ms: durationMs,
          bytes,
          error_class: null,
        };
      } catch (err) {
        const durationMs = Math.max(0, deps.clock.now().getTime() - startMs);
        return {
          encoder,
          ok: false,
          duration_ms: durationMs,
          bytes: 0,
          error_class: classifyError(err),
        };
      }
    };

    const ffmpegResult = await runEncoder('ffmpeg', deps.encoders.encodeFfmpeg);
    const lamejsResult = await runEncoder('lamejs', deps.encoders.encodeLamejs);
    deps.logger.info('spike_encode_done', {
      ffmpeg_ok: ffmpegResult.ok,
      lamejs_ok: lamejsResult.ok,
    });

    res.status(200).json({
      ok: ffmpegResult.ok || lamejsResult.ok,
      results: [ffmpegResult, lamejsResult],
    });
  });

  app.get('/internal/spike/encode/output', async (req: Request, res: Response) => {
    const enc = typeof req.query.enc === 'string' ? req.query.enc : '';
    if (enc !== 'ffmpeg' && enc !== 'lamejs') {
      res.status(404).end();
      return;
    }
    const outPath = path.join(outputDir, encodeOutputFilename(enc));
    const buf = await readOutputFile(outPath);
    if (!buf) {
      res.status(404).end();
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  });

  app.post('/internal/spike/models', async (_req: Request, res: Response) => {
    const resolvedKey = resolveGeminiApiKey(deps.env);
    if (!resolvedKey) {
      const noKeyResults: ModelProbeItem[] = [
        SPIKE_MODEL_IDS.live,
        SPIKE_MODEL_IDS.transcribe,
        SPIKE_MODEL_IDS.flash,
        SPIKE_MODEL_IDS.ttsFlex,
      ].map((modelId) => ({
        model_id: modelId,
        ok: false,
        latency_ms: 0,
        error_class: 'NO_KEY',
      }));
      deps.logger.warn('spike_models_no_key', { key_env_names: [...GEMINI_API_KEY_ENV_NAMES] });
      res.status(200).json({
        key_env_name: null,
        key_present: false,
        results: noKeyResults,
        tts_speech_rate: null,
      });
      return;
    }

    try {
      const probe = await deps.probeModels(resolvedKey.apiKey);
      deps.logger.info('spike_models_probed', {
        key_env_name: resolvedKey.envName,
        count: probe.results.length,
      });
      res.status(200).json({
        key_env_name: resolvedKey.envName,
        key_present: true,
        results: probe.results,
        tts_speech_rate: probe.tts_speech_rate,
      });
    } catch (err) {
      const errorClass = classifyError(err);
      deps.logger.error('spike_models_failed', { error_class: errorClass });
      res.status(500).json({
        key_env_name: resolvedKey.envName,
        key_present: true,
        error_class: errorClass,
        results: [],
        tts_speech_rate: null,
      });
    }
  });

  if (deps.driveSpike) {
    registerDriveSpikeRoutes(app, {
      ...deps.driveSpike,
      internalSecret: deps.driveSpike.internalSecret ?? deps.env.ONCALL_V2_INTERNAL_SECRET ?? '',
    });
  }

  if (deps.liveRelay) {
    const controller = liveRelayController ?? createLiveRelayController(deps.liveRelay);
    registerLiveRelayReportRoute(app, controller, {
      internalSecret: deps.liveRelay.internalSecret ?? deps.env.ONCALL_V2_INTERNAL_SECRET ?? '',
      logger: deps.liveRelay.logger,
    });
  }

  app.use((_req: Request, res: Response) => {
    res.status(404).end();
  });

  return app;
}

export function attachSpikeWebSocket(
  server: http.Server,
  deps: Pick<SpikeDeps, 'env' | 'clock' | 'logger'>,
  options: { allowLiveRelayPath?: boolean } = {},
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  const allowLiveRelayPath = options.allowLiveRelayPath ?? false;

  wss.on('connection', (ws: WebSocket) => {
    deps.logger.info('spike_ws_connected');
    ws.send(
      JSON.stringify({
        type: 'connected',
        server_time_iso: deps.clock.now().toISOString(),
        server_time_ms: deps.clock.now().getTime(),
      }),
    );

    ws.on('message', (data: RawData) => {
      const payload = typeof data === 'string' ? data : data.toString('utf8');
      ws.send(
        JSON.stringify({
          type: 'echo',
          server_time_iso: deps.clock.now().toISOString(),
          server_time_ms: deps.clock.now().getTime(),
          payload,
        }),
      );
    });
  });

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (allowLiveRelayPath && pathname === LIVE_RELAY_WS_PATH) {
      return;
    }
    if (pathname !== '/internal/spike/ws-echo') {
      socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const expectedSecret = deps.env.ONCALL_V2_INTERNAL_SECRET ?? '';
    const headerVal = request.headers['x-internal-secret'];
    const providedSecret = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (!safeSecretEqual(providedSecret, expectedSecret)) {
      deps.logger.warn('spike_ws_auth_rejected', { path: pathname });
      socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  return wss;
}

export function createSpikeServer(deps: SpikeDeps): {
  app: Express;
  server: http.Server;
  wss: WebSocketServer;
  liveWss?: WebSocketServer;
} {
  const liveController = deps.liveRelay ? createLiveRelayController(deps.liveRelay) : null;
  const app = createSpikeApp(deps, liveController);
  const server = http.createServer(app);
  const wss = attachSpikeWebSocket(server, deps, { allowLiveRelayPath: Boolean(liveController) });
  if (deps.liveRelay && liveController) {
    const liveWss = attachLiveRelayWs(server, liveController, deps.liveRelay, {
      rejectOtherPaths: false,
    });
    return { app, server, wss, liveWss };
  }
  return { app, server, wss };
}
