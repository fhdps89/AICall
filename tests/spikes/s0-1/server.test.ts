import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { FixedClock } from '../../../server/adapters/clock.js';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { createSpikeLogger } from '../../../spikes/s0-1/logger.js';
import {
  GEMINI_API_KEY_AIS_CONVENTION_ENV_NAMES,
  GEMINI_API_KEY_FALLBACK_ENV_NAME,
  GEMINI_API_KEY_PREFERRED_ENV_NAME,
  SPIKE_MODEL_IDS,
} from '../../../spikes/s0-1/models.js';
import {
  createSpikeServer,
  parseMountInfoFsType,
  SPIKE_FIRESTORE_COLLECTION,
  type SpikeDeps,
  type SpikeFirestoreDb,
} from '../../../spikes/s0-1/server.js';

const FAKE_INTERNAL_SECRET = 'FAKE_INTERNAL_SECRET_S0_1_TEST_VALUE_32B';
const FAKE_SERVICE_ACCOUNT = 'FAKE_SERVICE_ACCOUNT_JSON_S0_1_TEST';
const FAKE_GEMINI_KEY = 'FAKE_GEMINI_API_KEY_S0_1_TEST';
const FAKE_PREFERRED_GEMINI_KEY = 'FAKE_ONCALL_V2_GEMINI_API_KEY_TEST';
const FAKE_AIS_API_KEY = 'FAKE_AIS_API_KEY_S0_1_TEST';
const FAKE_SECRETS = [
  FAKE_INTERNAL_SECRET,
  FAKE_SERVICE_ACCOUNT,
  FAKE_GEMINI_KEY,
  FAKE_PREFERRED_GEMINI_KEY,
  FAKE_AIS_API_KEY,
];

const SAMPLE_MOUNTINFO = [
  '22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
  '35 22 0:30 / /workspace rw,relatime - overlay overlay rw',
  '41 35 0:31 / /workspace/tmp rw,nosuid,nodev - tmpfs tmpfs rw',
].join('\n');

interface DbWriteCounts {
  set: number;
  update: number;
  delete: number;
  total: number;
}

function createCountingMockDb(): {
  db: SpikeFirestoreDb;
  getWriteCounts: () => DbWriteCounts;
} {
  const store = new Map<string, Record<string, unknown>>();
  const counts: DbWriteCounts = { set: 0, update: 0, delete: 0, total: 0 };

  const db: SpikeFirestoreDb = {
    collection: (col) => ({
      doc: (id) => {
        const key = `${col}/${id}`;
        return {
          set: async (data) => {
            counts.set += 1;
            counts.total += 1;
            store.set(key, { ...data });
          },
          get: async () => {
            const existing = store.get(key);
            return {
              exists: existing !== undefined,
              data: () => (existing ? { ...existing } : undefined),
            };
          },
          update: async (data) => {
            counts.update += 1;
            counts.total += 1;
            const existing = store.get(key) ?? {};
            store.set(key, { ...existing, ...data });
          },
          delete: async () => {
            counts.delete += 1;
            counts.total += 1;
            store.delete(key);
          },
        };
      },
    }),
  };

  return {
    db,
    getWriteCounts: () => ({ ...counts }),
  };
}

interface RunningTestServer {
  baseUrl: string;
  wsUrl: string;
  close: () => Promise<void>;
  logLines: string[];
  getDbWriteCounts: () => DbWriteCounts;
  capturedBodies: string[];
}

async function startTestServer(overrides: Partial<SpikeDeps> = {}): Promise<RunningTestServer> {
  const clock = overrides.clock ?? new FixedClock('2026-12-02T15:00:00.000Z');
  const logLines: string[] = [];
  const logger = overrides.logger ?? createSpikeLogger(clock, (line) => logLines.push(line));
  const mockDb = createCountingMockDb();
  const mockDrive = new MockDriveStore();

  const defaultDeps: SpikeDeps = {
    env: {
      FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SERVICE_ACCOUNT,
      ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_SECRET,
      K_SERVICE: 'aicall-v2-spike',
      K_REVISION: 'aicall-v2-spike-00001',
      HOSTNAME: 'spike-host-1',
    },
    clock,
    logger,
    detectFfmpeg: async () => false,
    db: mockDb.db,
    encoders: {
      encodeFfmpeg: null,
      encodeLamejs: async () => ({ bytes: 8640000 }),
    },
    readOutputFile: async (outPath) => {
      if (outPath.endsWith('spike-lamejs.mp3')) {
        return Buffer.from('FAKE_MP3_BYTES');
      }
      return null;
    },
    readMountInfo: async () => SAMPLE_MOUNTINFO,
    cwd: '/workspace/tmp/app',
    probeModels: async () => ({
      results: [
        { model_id: SPIKE_MODEL_IDS.live, ok: true, latency_ms: 50, error_class: null },
        { model_id: SPIKE_MODEL_IDS.transcribe, ok: true, latency_ms: 40, error_class: null },
        { model_id: SPIKE_MODEL_IDS.flash, ok: true, latency_ms: 30, error_class: null },
        { model_id: SPIKE_MODEL_IDS.ttsFlex, ok: true, latency_ms: 60, error_class: null },
      ],
      tts_speech_rate: { chars: 109, duration_sec: 7.2, chars_per_sec: 15.14 },
    }),
    driveSpike: {
      driveStore: mockDrive,
      saveDriveState: async (state) => {
        await mockDb.db.collection('system_state').doc('drive').set({ ...state });
      },
      clock,
      makeSyntheticFile: async (bytes) => ({ path: `/tmp/FAKE_${bytes}.mp3`, size: bytes, sha256: '0'.repeat(64) }),
      removeLocal: async () => {},
      log: logger,
      internalSecret: FAKE_INTERNAL_SECRET,
    },
    liveRelay: {
      connectLive: async () => ({
        sendAudio: () => {},
        injectText: async () => {},
        close: () => {},
      }),
      clock,
      logger,
      internalSecret: FAKE_INTERNAL_SECRET,
    },
    ...overrides,
  };

  const { server, wss, liveWss } = createSpikeServer(defaultDeps);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/internal/spike/ws-echo`;

  return {
    baseUrl,
    wsUrl,
    logLines,
    getDbWriteCounts: mockDb.getWriteCounts,
    capturedBodies: [],
    close: async () => {
      const sockets: WebSocketServer[] = liveWss ? [wss, liveWss] : [wss];
      for (const s of sockets) {
        for (const client of s.clients) {
          client.terminate();
        }
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function expectNoLeakedSecrets(texts: string[]): void {
  for (const text of texts) {
    for (const secret of FAKE_SECRETS) {
      expect(text).not.toContain(secret);
    }
  }
}

async function probeWsStatus(url: string, headers?: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.on('open', () => {
      ws.close();
      resolve({ status: 101, body: '' });
    });
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      res.on('end', () => {
        ws.terminate();
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    ws.on('error', (err) => {
      reject(err);
    });
  });
}

describe('spikes/s0-1/server', () => {
  const servers: RunningTestServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  it('parses Linux /proc/self/mountinfo longest matching mount point', () => {
    expect(parseMountInfoFsType(SAMPLE_MOUNTINFO, '/workspace/tmp/app')).toBe('tmpfs');
    expect(parseMountInfoFsType(SAMPLE_MOUNTINFO, '/workspace/app')).toBe('overlay');
    expect(parseMountInfoFsType(SAMPLE_MOUNTINFO, '/etc')).toBe('ext4');
    expect(parseMountInfoFsType(null, '/workspace')).toBeNull();
  });

  it('returns 404 with empty body on all HTTP and WS routes when X-Internal-Secret is missing, wrong, or mismatched length', async () => {
    const srv = await startTestServer();
    servers.push(srv);

    const httpRoutes: Array<{ method: 'GET' | 'POST'; path: string }> = [
      { method: 'GET', path: '/internal/spike/platform' },
      { method: 'POST', path: '/internal/spike/firestore-write' },
      { method: 'POST', path: '/internal/spike/encode' },
      { method: 'GET', path: '/internal/spike/encode/output?enc=lamejs' },
      { method: 'POST', path: '/internal/spike/models' },
    ];

    const invalidHeaders: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'missing', headers: {} },
      { label: 'wrong_same_len', headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET.replace('B', 'C') } },
      { label: 'shorter', headers: { 'X-Internal-Secret': 'FAKE_SHORT' } },
      { label: 'longer', headers: { 'X-Internal-Secret': `${FAKE_INTERNAL_SECRET}_EXTRA` } },
    ];

    for (const route of httpRoutes) {
      for (const variant of invalidHeaders) {
        const res = await fetch(`${srv.baseUrl}${route.path}`, {
          method: route.method,
          headers: variant.headers,
        });
        const body = await res.text();
        srv.capturedBodies.push(body);
        expect(res.status, `${route.method} ${route.path} (${variant.label})`).toBe(404);
        expect(body).toBe('');
      }
    }

    for (const variant of invalidHeaders) {
      const wsRes = await probeWsStatus(
        srv.wsUrl,
        Object.keys(variant.headers).length > 0 ? variant.headers : undefined,
      );
      srv.capturedBodies.push(wsRes.body);
      expect(wsRes.status, `WS (${variant.label})`).toBe(404);
      expect(wsRes.body).toBe('');
    }

    expect(srv.getDbWriteCounts()).toEqual({ set: 0, update: 0, delete: 0, total: 0 });
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('serves all GET routes (platform, encode/output, drive/quota, live/report) with zero DB writes', async () => {
    const clock = new FixedClock('2026-12-02T15:00:00.000Z');
    const srv = await startTestServer({ clock });
    servers.push(srv);

    clock.advanceBy(2500);
    const platformRes = await fetch(`${srv.baseUrl}/internal/spike/platform`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const platformText = await platformRes.text();
    srv.capturedBodies.push(platformText);
    expect(platformRes.status).toBe(200);
    const platformJson = JSON.parse(platformText) as {
      fs_type: string;
      uptime_ms: number;
      ffmpeg_available: boolean;
      instance: Record<string, string>;
      secrets_present: Record<string, boolean>;
    };
    expect(platformJson.fs_type).toBe('tmpfs');
    expect(platformJson.uptime_ms).toBe(2500);
    expect(platformJson.ffmpeg_available).toBe(false);
    expect(platformJson.instance.K_REVISION).toBe('aicall-v2-spike-00001');
    expect(platformJson.secrets_present).toEqual({
      FIREBASE_SERVICE_ACCOUNT_JSON: true,
      ONCALL_V2_INTERNAL_SECRET: true,
      [GEMINI_API_KEY_PREFERRED_ENV_NAME]: false,
      [GEMINI_API_KEY_FALLBACK_ENV_NAME]: false,
      API_KEY: false,
      GOOGLE_API_KEY: false,
      GOOGLE_GENAI_API_KEY: false,
    });
    expect(GEMINI_API_KEY_AIS_CONVENTION_ENV_NAMES).toEqual([
      'API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GENAI_API_KEY',
    ]);

    const outputRes = await fetch(`${srv.baseUrl}/internal/spike/encode/output?enc=lamejs`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const outputText = await outputRes.text();
    srv.capturedBodies.push(outputText);
    expect(outputRes.status).toBe(200);
    expect(outputRes.headers.get('content-type')).toContain('audio/mpeg');
    expect(outputText).toBe('FAKE_MP3_BYTES');

    const missingOutputRes = await fetch(`${srv.baseUrl}/internal/spike/encode/output?enc=ffmpeg`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(missingOutputRes.status).toBe(404);

    const quotaRes = await fetch(`${srv.baseUrl}/internal/spike/drive/quota`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const quotaText = await quotaRes.text();
    srv.capturedBodies.push(quotaText);
    expect(quotaRes.status).toBe(200);
    expect(JSON.parse(quotaText)).toMatchObject({ ok: true, usage: 1024 });

    const liveReportRes = await fetch(`${srv.baseUrl}/internal/spike/live/report`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const liveReportText = await liveReportRes.text();
    srv.capturedBodies.push(liveReportText);
    expect(liveReportRes.status).toBe(200);
    expect(JSON.parse(liveReportText)).toMatchObject({ status: 'idle', go_away_count: 0 });

    expect(srv.getDbWriteCounts()).toEqual({ set: 0, update: 0, delete: 0, total: 0 });
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('performs Firestore roundtrip on POST /internal/spike/firestore-write in spike_s0', async () => {
    const srv = await startTestServer();
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/firestore-write`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    srv.capturedBodies.push(text);
    expect(res.status).toBe(200);
    const data = JSON.parse(text) as { ok: boolean; collection: string; line: string };
    expect(data.ok).toBe(true);
    expect(data.collection).toBe(SPIKE_FIRESTORE_COLLECTION);
    expect(data.line).toContain('ADMIN_WRITE_OK');
    expect(srv.getDbWriteCounts()).toEqual({ set: 1, update: 0, delete: 1, total: 2 });
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('handles missing or failing encoders gracefully without crashing the server', async () => {
    const srv = await startTestServer({
      encoders: {
        encodeFfmpeg: null,
        encodeLamejs: null,
      },
    });
    servers.push(srv);

    const encodeRes = await fetch(`${srv.baseUrl}/internal/spike/encode`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const encodeText = await encodeRes.text();
    srv.capturedBodies.push(encodeText);
    expect(encodeRes.status).toBe(200);
    const encodeJson = JSON.parse(encodeText) as {
      ok: boolean;
      results: Array<{ encoder: string; ok: boolean; error_class: string | null }>;
    };
    expect(encodeJson.ok).toBe(false);
    expect(encodeJson.results).toEqual([
      { encoder: 'ffmpeg', ok: false, duration_ms: 0, bytes: 0, error_class: 'ENCODER_UNAVAILABLE' },
      { encoder: 'lamejs', ok: false, duration_ms: 0, bytes: 0, error_class: 'ENCODER_UNAVAILABLE' },
    ]);

    // Server remains alive and serves subsequent requests
    const aliveRes = await fetch(`${srv.baseUrl}/internal/spike/platform`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(aliveRes.status).toBe(200);
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('returns 200 with lamejs result and ffmpeg ENCODER_UNAVAILABLE when encodeFfmpeg is null', async () => {
    const clock = new FixedClock('2026-12-02T15:00:00.000Z');
    const srv = await startTestServer({
      clock,
      encoders: {
        encodeFfmpeg: null,
        encodeLamejs: async () => {
          clock.advanceBy(15);
          return { bytes: 8640000 };
        },
      },
    });
    servers.push(srv);

    const encodeRes = await fetch(`${srv.baseUrl}/internal/spike/encode`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const encodeText = await encodeRes.text();
    srv.capturedBodies.push(encodeText);
    expect(encodeRes.status).toBe(200);
    const encodeJson = JSON.parse(encodeText) as {
      ok: boolean;
      results: Array<{
        encoder: string;
        ok: boolean;
        duration_ms: number;
        bytes: number;
        error_class: string | null;
      }>;
    };
    expect(encodeJson.ok).toBe(true);
    expect(encodeJson.results).toEqual([
      { encoder: 'ffmpeg', ok: false, duration_ms: 0, bytes: 0, error_class: 'ENCODER_UNAVAILABLE' },
      { encoder: 'lamejs', ok: true, duration_ms: 15, bytes: 8640000, error_class: null },
    ]);
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('returns error_class when encoders throw exceptions and keeps serving subsequent requests', async () => {
    const clock = new FixedClock('2026-12-02T15:00:00.000Z');
    const srv = await startTestServer({
      clock,
      encoders: {
        encodeFfmpeg: async () => {
          clock.advanceBy(10);
          throw Object.assign(new Error('ffmpeg binary failed'), { code: 'ENOENT' });
        },
        encodeLamejs: async () => {
          clock.advanceBy(5);
          throw new TypeError('lamejs buffer error');
        },
      },
    });
    servers.push(srv);

    const encodeRes = await fetch(`${srv.baseUrl}/internal/spike/encode`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const encodeText = await encodeRes.text();
    srv.capturedBodies.push(encodeText);
    expect(encodeRes.status).toBe(200);
    const encodeJson = JSON.parse(encodeText) as {
      ok: boolean;
      results: Array<{
        encoder: string;
        ok: boolean;
        duration_ms: number;
        bytes: number;
        error_class: string | null;
      }>;
    };
    expect(encodeJson.ok).toBe(false);
    expect(encodeJson.results).toEqual([
      { encoder: 'ffmpeg', ok: false, duration_ms: 10, bytes: 0, error_class: 'ENOENT' },
      { encoder: 'lamejs', ok: false, duration_ms: 5, bytes: 0, error_class: 'TypeError' },
    ]);

    const aliveRes = await fetch(`${srv.baseUrl}/internal/spike/platform`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const aliveText = await aliveRes.text();
    srv.capturedBodies.push(aliveText);
    expect(aliveRes.status).toBe(200);
    const aliveJson = JSON.parse(aliveText) as { fs_type: string; ffmpeg_available: boolean };
    expect(aliveJson.fs_type).toBe('tmpfs');
    expect(aliveJson.ffmpeg_available).toBe(false);
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('never leaks error messages from Firestore roundtrip or model probe failures in responses or logs', async () => {
    const leakedToken = 'FAKE_SECRET_VALUE_123';
    const srv = await startTestServer({
      env: {
        FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SERVICE_ACCOUNT,
        ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_SECRET,
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: FAKE_GEMINI_KEY,
      },
      runFirestoreRoundtrip: async () => {
        throw new Error(`firestore write error with ${leakedToken}`);
      },
      probeModels: async () => {
        throw new Error(`model probe error with ${leakedToken}`);
      },
    });
    servers.push(srv);

    const fsRes = await fetch(`${srv.baseUrl}/internal/spike/firestore-write`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const fsText = await fsRes.text();
    srv.capturedBodies.push(fsText);
    expect(fsRes.status).toBe(500);
    expect(fsText).not.toContain(leakedToken);
    const fsJson = JSON.parse(fsText) as { ok: boolean; error_class: string; line: string };
    expect(fsJson.ok).toBe(false);
    expect(fsJson.error_class).toBe('Error');
    expect(fsJson.line).toBe('ADMIN_WRITE_FAIL error_class=Error');

    const modelsRes = await fetch(`${srv.baseUrl}/internal/spike/models`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const modelsText = await modelsRes.text();
    srv.capturedBodies.push(modelsText);
    expect(modelsRes.status).toBe(500);
    expect(modelsText).not.toContain(leakedToken);
    const modelsJson = JSON.parse(modelsText) as {
      key_present: boolean;
      error_class: string;
      results: unknown[];
      tts_speech_rate: unknown;
    };
    expect(modelsJson.key_present).toBe(true);
    expect(modelsJson.error_class).toBe('Error');
    expect(modelsJson.results).toEqual([]);
    expect(modelsJson.tts_speech_rate).toBeNull();

    expect(srv.logLines.length).toBeGreaterThanOrEqual(2);
    for (const logLine of srv.logLines) {
      expect(logLine).not.toContain(leakedToken);
    }
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('returns NO_KEY for all models without invoking probeModels when Gemini key is missing', async () => {
    const probeSpy = vi.fn(async () => ({
      results: [],
      tts_speech_rate: null,
    }));
    const srv = await startTestServer({
      probeModels: probeSpy,
    });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/models`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    srv.capturedBodies.push(text);
    expect(res.status).toBe(200);
    const json = JSON.parse(text) as {
      key_present: boolean;
      results: Array<{ model_id: string; ok: boolean; error_class: string | null }>;
    };
    expect(json.key_present).toBe(false);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(json.results).toHaveLength(4);
    for (const item of json.results) {
      expect(item.ok).toBe(false);
      expect(item.error_class).toBe('NO_KEY');
    }
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('invokes probeModels once when Gemini key is present and never leaks the key', async () => {
    const probeSpy = vi.fn(async (_apiKey: string) => ({
      results: [
        { model_id: SPIKE_MODEL_IDS.live, ok: true, latency_ms: 45, error_class: null },
        { model_id: SPIKE_MODEL_IDS.transcribe, ok: true, latency_ms: 35, error_class: null },
        { model_id: SPIKE_MODEL_IDS.flash, ok: true, latency_ms: 25, error_class: null },
        { model_id: SPIKE_MODEL_IDS.ttsFlex, ok: true, latency_ms: 55, error_class: null },
      ],
      tts_speech_rate: { chars: 109, duration_sec: 7.2, chars_per_sec: 15.14 },
    }));
    const srv = await startTestServer({
      env: {
        FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SERVICE_ACCOUNT,
        ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_SECRET,
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: FAKE_GEMINI_KEY,
      },
      probeModels: probeSpy,
    });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/models`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    srv.capturedBodies.push(text);
    expect(res.status).toBe(200);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    const json = JSON.parse(text) as {
      key_present: boolean;
      results: Array<{ model_id: string; ok: boolean }>;
      tts_speech_rate: { chars_per_sec: number };
    };
    expect(json.key_present).toBe(true);
    expect(json.results).toHaveLength(4);
    expect(json.tts_speech_rate.chars_per_sec).toBe(15.14);
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });


  it('prefers ONCALL_V2_GEMINI_API_KEY over GEMINI_API_KEY and does not leak either value', async () => {
    const probeSpy = vi.fn(async (_apiKey: string) => ({
      results: [
        { model_id: SPIKE_MODEL_IDS.live, ok: true, latency_ms: 45, error_class: null },
        { model_id: SPIKE_MODEL_IDS.transcribe, ok: true, latency_ms: 35, error_class: null },
        { model_id: SPIKE_MODEL_IDS.flash, ok: true, latency_ms: 25, error_class: null },
        { model_id: SPIKE_MODEL_IDS.ttsFlex, ok: true, latency_ms: 55, error_class: null },
      ],
      tts_speech_rate: { chars: 109, duration_sec: 7.2, chars_per_sec: 15.14 },
    }));
    const srv = await startTestServer({
      env: {
        FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SERVICE_ACCOUNT,
        ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_SECRET,
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: FAKE_GEMINI_KEY,
        [GEMINI_API_KEY_PREFERRED_ENV_NAME]: FAKE_PREFERRED_GEMINI_KEY,
        API_KEY: FAKE_AIS_API_KEY,
      },
      probeModels: probeSpy,
    });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/models`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    srv.capturedBodies.push(text);
    expect(res.status).toBe(200);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(probeSpy).toHaveBeenCalledWith(FAKE_PREFERRED_GEMINI_KEY);
    const json = JSON.parse(text) as { key_present: boolean; key_env_name: string };
    expect(json.key_present).toBe(true);
    expect(json.key_env_name).toBe(GEMINI_API_KEY_PREFERRED_ENV_NAME);
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('falls back to API_KEY when preferred and GEMINI_API_KEY are missing and does not leak the value', async () => {
    const probeSpy = vi.fn(async (_apiKey: string) => ({
      results: [
        { model_id: SPIKE_MODEL_IDS.live, ok: true, latency_ms: 45, error_class: null },
        { model_id: SPIKE_MODEL_IDS.transcribe, ok: true, latency_ms: 35, error_class: null },
        { model_id: SPIKE_MODEL_IDS.flash, ok: true, latency_ms: 25, error_class: null },
        { model_id: SPIKE_MODEL_IDS.ttsFlex, ok: true, latency_ms: 55, error_class: null },
      ],
      tts_speech_rate: { chars: 109, duration_sec: 7.2, chars_per_sec: 15.14 },
    }));
    const srv = await startTestServer({
      env: {
        FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SERVICE_ACCOUNT,
        ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_SECRET,
        API_KEY: FAKE_AIS_API_KEY,
      },
      probeModels: probeSpy,
    });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/models`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    srv.capturedBodies.push(text);
    expect(res.status).toBe(200);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(probeSpy).toHaveBeenCalledWith(FAKE_AIS_API_KEY);
    const json = JSON.parse(text) as { key_present: boolean; key_env_name: string };
    expect(json.key_present).toBe(true);
    expect(json.key_env_name).toBe('API_KEY');
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('serves the public status page at / and /index.html without a secret when publicIndexPath is set', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'onecall-s0-ais-index-'));
    const indexPath = path.join(tmpDir, 'index.html');
    const html = '<!DOCTYPE html><html lang="ko"><head><title>원콜 V2 시험</title></head><body><h1>원콜 V2 시험 중입니다</h1></body></html>';
    await fs.writeFile(indexPath, html, 'utf8');
    const srv = await startTestServer({ publicIndexPath: indexPath });
    servers.push(srv);

    for (const pathName of ['/', '/index.html']) {
      const res = await fetch(`${srv.baseUrl}${pathName}`);
      const body = await res.text();
      srv.capturedBodies.push(body);
      expect(res.status, pathName).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(body).toContain('원콜 V2 시험 중입니다');
    }

    const guarded = await fetch(`${srv.baseUrl}/internal/spike/platform`);
    const guardedBody = await guarded.text();
    srv.capturedBodies.push(guardedBody);
    expect(guarded.status).toBe(404);
    expect(guardedBody).toBe('');
    expect(srv.getDbWriteCounts()).toEqual({ set: 0, update: 0, delete: 0, total: 0 });
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('echoes WS messages with FixedClock server timestamp when X-Internal-Secret matches', async () => {
    const clock = new FixedClock('2026-12-02T15:00:00.000Z');
    const srv = await startTestServer({ clock });
    servers.push(srv);

    const messages = await new Promise<string[]>((resolve, reject) => {
      const received: string[] = [];
      const ws = new WebSocket(srv.wsUrl, {
        headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
      });
      ws.on('message', (data) => {
        received.push(data.toString('utf8'));
        if (received.length === 1) {
          clock.advanceBy(1000);
          ws.send('ping-1');
        } else if (received.length === 2) {
          ws.close();
          resolve(received);
        }
      });
      ws.on('error', (err) => reject(err));
    });

    const connected = JSON.parse(messages[0] ?? '{}') as { type: string; server_time_iso: string };
    const echoed = JSON.parse(messages[1] ?? '{}') as {
      type: string;
      server_time_iso: string;
      payload: string;
    };
    expect(connected.type).toBe('connected');
    expect(connected.server_time_iso).toBe('2026-12-02T15:00:00.000Z');
    expect(echoed.type).toBe('echo');
    expect(echoed.server_time_iso).toBe('2026-12-02T15:00:01.000Z');
    expect(echoed.payload).toBe('ping-1');
    expectNoLeakedSecrets([...srv.logLines, ...messages]);
  });

  it('answers HEAD / and HEAD /index.html with 200 and an empty body', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'onecall-s0-ais-head-'));
    const indexPath = path.join(tmpDir, 'index.html');
    const html = '<!DOCTYPE html><html lang="ko"><head><title>원콜 V2 시험</title></head><body><h1>원콜 V2 시험 중입니다</h1></body></html>';
    await fs.writeFile(indexPath, html, 'utf8');
    const srv = await startTestServer({ publicIndexPath: indexPath });
    servers.push(srv);

    for (const pathName of ['/', '/index.html']) {
      const res = await fetch(`${srv.baseUrl}${pathName}`, { method: 'HEAD' });
      const body = await res.text();
      srv.capturedBodies.push(body);
      expect(res.status, pathName).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(body).toBe('');
    }
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });

  it('returns 404 when publicIndexPath does not exist', async () => {
    const missing = path.join(os.tmpdir(), 'onecall-s0-ais-missing-index.html');
    const srv = await startTestServer({ publicIndexPath: missing });
    servers.push(srv);
    const res = await fetch(`${srv.baseUrl}/`);
    const body = await res.text();
    srv.capturedBodies.push(body);
    expect(res.status).toBe(404);
    expect(body).toBe('');
    expectNoLeakedSecrets([...srv.logLines, ...srv.capturedBodies]);
  });
});
