import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 스파이크 앱의 기본 Firebase 앱 초기화만 가짜로 바꾼다(Timestamp 등 나머지는 실제 모듈).
vi.mock('firebase-admin/app', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase-admin/app')>()),
  cert: vi.fn(() => ({})),
  getApps: vi.fn(() => []),
  initializeApp: vi.fn(() => ({ name: 'fake-oncall-v2-publish-test-app' })),
}));

vi.mock('firebase-admin/firestore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase-admin/firestore')>()),
  getFirestore: vi.fn(() => ({ settings: vi.fn(), collection: vi.fn() })),
}));

import { hasClientBuild, isSpikePath, publishClientDir, startPublishEntry, type PublishEntry } from '../server.js';
import { createTestEnv, TEST_ALLOWED_ORIGIN, type TestEnv } from './helpers/createTestEnv.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_INTERNAL = 'FAKE_ONCALL_V2_INTERNAL_SECRET_FOR_PUBLISH_TEST';
const FAKE_SA_JSON = JSON.stringify({ type: 'service_account', project_id: 'fake-publish-test', client_email: 'fake@example.test', private_key: 'FAKE_PRIVATE_KEY_NOT_A_SECRET' });
const V2_ENV = {
  FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_JSON,
  ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL,
  ONCALL_V2_DRIVE_CLIENT_ID: 'FAKE_DRIVE_CLIENT_ID',
  ONCALL_V2_DRIVE_CLIENT_SECRET: 'FAKE_DRIVE_CLIENT_SECRET',
  ONCALL_V2_DRIVE_REFRESH_TOKEN: 'FAKE_DRIVE_REFRESH_TOKEN',
  ONCALL_V2_VAPID_PUBLIC_KEY: 'FAKE_VAPID_PUBLIC',
  ONCALL_V2_VAPID_PRIVATE_KEY: 'FAKE_VAPID_PRIVATE',
  ONCALL_V2_VAPID_SUBJECT: 'mailto:fake-ops@example.test',
};
const SPIKE_ENV_KEYS = ['FIREBASE_SERVICE_ACCOUNT_JSON', 'ONCALL_V2_INTERNAL_SECRET', 'ONCALL_V2_GEMINI_API_KEY', 'GEMINI_API_KEY', 'API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'] as const;

let tmpDir: string;
let clientDir: string;
let saved: Record<string, string | undefined>;
const entries: PublishEntry[] = [];
const testEnvs: TestEnv[] = [];

function writeFakeClient(dir: string): void {
  mkdirSync(path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/index-FAKE.js"></script>V2_CLIENT_MARKER</body></html>');
  writeFileSync(path.join(dir, 'assets', 'index-FAKE.js'), 'console.log("v2");');
  writeFileSync(path.join(dir, 'sw.js'), 'self.addEventListener("push", () => {});');
  writeFileSync(path.join(dir, 'manifest.webmanifest'), '{"name":"원콜"}');
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aicall-publish-'));
  clientDir = path.join(tmpDir, 'client');
  saved = Object.fromEntries(SPIKE_ENV_KEYS.map((key) => [key, process.env[key]]));
  // 스파이크 앱은 process.env를 읽는다. Gemini 키는 지워 live relay를 끈다.
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = FAKE_SA_JSON;
  process.env.ONCALL_V2_INTERNAL_SECRET = FAKE_INTERNAL;
  for (const key of SPIKE_ENV_KEYS.slice(2)) delete process.env[key];
});

afterEach(async () => {
  while (entries.length > 0) {
    const entry = entries.pop() as PublishEntry;
    if (entry.server.listening) await new Promise<void>((resolve) => entry.server.close(() => resolve()));
  }
  for (const env of testEnvs.splice(0)) env.dispose();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

async function listen(entry: PublishEntry): Promise<number> {
  entries.push(entry);
  await new Promise<void>((resolve) => entry.server.listen(0, '127.0.0.1', () => resolve()));
  return (entry.server.address() as AddressInfo).port;
}

function request(port: number, urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; type: string; cache: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          type: String(res.headers['content-type'] ?? ''),
          cache: String(res.headers['cache-control'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

/** WS 업그레이드를 보내고 거절 상태줄의 코드를 돌려준다. */
function upgradeStatus(port: number, urlPath: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
    });
    req.on('response', (res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on('error', reject);
    req.end();
  });
}

async function startV2(): Promise<PublishEntry> {
  const testEnv = createTestEnv();
  testEnvs.push(testEnv);
  return startPublishEntry({
    env: V2_ENV,
    here: REPO_ROOT,
    clientDir,
    listen: false,
    v2: { deps: testEnvDeps(testEnv), encoders: { ffmpeg: false, lamejs: true }, sink: () => undefined },
  });
}

// createTestEnv는 deps를 직접 내주지 않는다. 앱이 쓰는 것과 같은 모의 의존성으로 다시 묶는다.
function testEnvDeps(env: TestEnv) {
  return {
    db: env.store,
    auth: env.auth,
    clock: env.clock,
    internalSecret: env.internalSecret,
    allowedOrigins: [env.allowedOrigin],
    drive: env.drive,
    driveGuard: env.driveGuard,
    call: { llm: env.llm, createLiveEngine: () => env.liveFactory(), engineName: 'mock-live' },
    sink: () => undefined,
  };
}

describe('publish entry (npm start / server.ts)', () => {
  it('recognises spike paths only under /internal/spike', () => {
    expect(isSpikePath('/internal/spike/platform')).toBe(true);
    expect(isSpikePath('/internal/spike')).toBe(true);
    expect(isSpikePath('/internal/spikes')).toBe(false);
    expect(isSpikePath('/internal/jobs/deliveries/run')).toBe(false);
    expect(isSpikePath('/api/health')).toBe(false);
  });

  it('ships a committed client build whose index references existing assets', () => {
    const dir = publishClientDir(REPO_ROOT);
    expect(hasClientBuild(dir)).toBe(true);
    const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1] as string);
    expect(refs.some((ref) => ref.startsWith('/assets/index-'))).toBe(true);
    for (const ref of refs) expect(existsSync(path.join(dir, ref)), ref).toBe(true);
    expect(existsSync(path.join(dir, 'sw.js'))).toBe(true);
    expect(existsSync(path.join(dir, 'manifest.webmanifest'))).toBe(true);
  });

  it('serves the V2 client, SPA routes, sw.js and manifest publicly when V2 starts', async () => {
    writeFakeClient(clientDir);
    const entry = await startV2();
    expect(entry.mode).toBe('v2');
    const port = await listen(entry);

    for (const route of ['/', '/index.html', '/login', '/call', '/lecture/2026-12-05', '/coach']) {
      const res = await request(port, route);
      expect(res.status, route).toBe(200);
      expect(res.type, route).toContain('text/html');
      expect(res.body, route).toContain('V2_CLIENT_MARKER');
      expect(res.body, route).not.toContain('원콜 V2 시험 중입니다');
    }
    expect((await request(port, '/')).cache).toContain('no-store');

    const asset = await request(port, '/assets/index-FAKE.js');
    expect(asset.status).toBe(200);
    expect(asset.type).toContain('javascript');
    expect(asset.cache).toContain('immutable');
    const sw = await request(port, '/sw.js');
    expect(sw.status).toBe(200);
    expect(sw.cache).toBe('no-cache');
    expect((await request(port, '/manifest.webmanifest')).status).toBe(200);
    // 없는 번들 파일은 index로 덮지 않는다.
    expect((await request(port, '/assets/missing-0000.js')).status).toBe(404);
  });

  it('routes /api and /ws/call to the V2 app when V2 starts', async () => {
    writeFakeClient(clientDir);
    const port = await listen(await startV2());

    const health = await request(port, '/api/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, status: 'ok' });
    // 세션 없는 API는 V2 인증 체인이 401로 막는다(화면 index가 아니다).
    const home = await request(port, '/api/home');
    expect(home.status).toBe(401);
    expect(home.type).toContain('application/json');
    // 알 수 없는 /api 경로도 화면 index를 돌려주지 않는다.
    expect((await request(port, '/api/nope')).body).not.toContain('V2_CLIENT_MARKER');

    // /ws/call은 V2 검사(Origin 403, 쿠키 401)를 받는다. 스파이크로 갔다면 404였다.
    expect(await upgradeStatus(port, '/ws/call')).toBe(403);
    expect(await upgradeStatus(port, '/ws/call', { Origin: TEST_ALLOWED_ORIGIN })).toBe(401);
    expect(await upgradeStatus(port, '/ws/unknown')).toBe(404);
  });

  it('keeps spike and V2 internal routes secret-protected (404 without the secret) in V2 mode', async () => {
    writeFakeClient(clientDir);
    const port = await listen(await startV2());
    for (const route of ['/internal/spike/platform', '/internal/spike/encode/output', '/internal/jobs/deliveries/run']) {
      const res = await request(port, route);
      expect(res.status, route).toBe(404);
      expect(res.body, route).not.toContain('V2_CLIENT_MARKER');
      expect(res.body, route).not.toContain(FAKE_INTERNAL);
    }
    expect(await upgradeStatus(port, '/internal/spike/ws-echo')).toBe(404);
    // 비밀이 맞으면 스파이크 앱이 받는다(404가 아니다).
    const allowed = await request(port, '/internal/spike/platform', { 'X-Internal-Secret': FAKE_INTERNAL });
    expect(allowed.status).not.toBe(404);
  });

  it('stays on the test notice when V2 secrets (VAPID, drive) are missing, and keeps spike routes secret-protected', async () => {
    writeFakeClient(clientDir);
    const lines: string[] = [];
    const entry = await startPublishEntry({
      env: { FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_JSON, ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL },
      here: REPO_ROOT,
      clientDir,
      listen: false,
      v2: { sink: (line) => lines.push(line) },
    });
    expect(entry.mode).toBe('notice');
    expect(entry.reason).toBe('v2_startup_failed');
    expect(lines.join('\n')).toContain('ONCALL_V2_VAPID_PUBLIC_KEY');
    expect(lines.join('\n')).not.toContain(FAKE_INTERNAL);
    const port = await listen(entry);
    const res = await request(port, '/');
    expect(res.status).toBe(200);
    expect(res.body).toContain('원콜 V2 시험 중입니다');
    expect((await request(port, '/api/health')).status).toBe(404);
    expect((await request(port, '/internal/spike/platform')).status).toBe(404);
  });

  it('stays on the test notice when the client build is missing', async () => {
    const testEnv = createTestEnv();
    testEnvs.push(testEnv);
    const entry = await startPublishEntry({ env: V2_ENV, here: REPO_ROOT, clientDir, listen: false, v2: { deps: testEnvDeps(testEnv), encoders: { ffmpeg: false, lamejs: true }, sink: () => undefined } });
    expect(entry.mode).toBe('notice');
    expect(entry.reason).toBe('client_build_missing');
    const port = await listen(entry);
    expect((await request(port, '/')).body).toContain('원콜 V2 시험 중입니다');
  });

  it('npm start keeps listening on the test notice without VAPID and drive secrets (no exit)', async () => {
    // 프로세스가 실제 firebase-admin cert()를 지나도록 시험 중에만 만든 일회용 키(실제 키 아님).
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const port = 18000 + Math.floor(Math.random() * 1000);
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL, FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: 'service_account', project_id: 'fake-publish-test', client_email: 'fake@example.test', private_key: privateKey }) };
    for (const key of [...SPIKE_ENV_KEYS.slice(2), 'ONCALL_V2_DRIVE_CLIENT_ID', 'ONCALL_V2_DRIVE_CLIENT_SECRET', 'ONCALL_V2_DRIVE_REFRESH_TOKEN', 'ONCALL_V2_VAPID_PUBLIC_KEY', 'ONCALL_V2_VAPID_PRIVATE_KEY', 'ONCALL_V2_VAPID_SUBJECT']) delete env[key];
    const child = spawn('npm', ['start'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let exitCode: number | null | undefined;
    child.stdout.on('data', (buf: Buffer) => (out += buf.toString('utf8')));
    child.stderr.on('data', (buf: Buffer) => (out += buf.toString('utf8')));
    child.on('exit', (code) => (exitCode = code));
    try {
      const deadline = Date.now() + 20_000;
      while (!out.includes('spike_server_listening') && exitCode === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(exitCode, out).toBeUndefined();
      expect(out).toContain('"mode":"notice"');
      expect(out).toContain('ONCALL_V2_VAPID_PUBLIC_KEY');
      expect(out).not.toContain(FAKE_INTERNAL);
      expect(out).not.toContain('PRIVATE KEY');
      const res = await request(port, '/');
      expect(res.status).toBe(200);
      expect(res.body).toContain('원콜 V2 시험 중입니다');
      expect(exitCode).toBeUndefined();
    } finally {
      child.kill('SIGTERM');
    }
  }, 30_000);
});
