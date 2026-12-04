import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

// server.ts가 새 서버 모듈도 불러오므로(Timestamp 등) 부분 모의로 둔다.
vi.mock('firebase-admin/app', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase-admin/app')>()),
  cert: vi.fn(() => ({})),
  getApps: vi.fn(() => []),
  initializeApp: vi.fn(() => ({ name: 'fake-oncall-v2-test-app' })),
}));

vi.mock('firebase-admin/firestore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase-admin/firestore')>()),
  getFirestore: vi.fn(() => ({
    settings: vi.fn(),
    collection: vi.fn(),
  })),
}));

import { aisPublicIndexPath, createAisStartOptions } from '../../../server.js';
import { startSpikeServer } from '../../../spikes/s0-1/main.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FAKE_INTERNAL = 'FAKE_ONCALL_V2_INTERNAL_SECRET_FOR_ENTRY_TEST';
const FAKE_GEMINI = 'FAKE_GEMINI_API_KEY_FOR_ENTRY_TEST';
const FAKE_PREFERRED = 'FAKE_ONCALL_V2_GEMINI_API_KEY_FOR_ENTRY_TEST';
const FAKE_SERVICE_ACCOUNT_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'fake-oncall-v2-test',
  client_email: 'fake-test@example.com',
  private_key: 'FAKE_PRIVATE_KEY_NOT_A_SECRET',
});
const LEAK_NEEDLES = [
  FAKE_INTERNAL,
  FAKE_GEMINI,
  FAKE_PREFERRED,
  'FAKE_PRIVATE_KEY_NOT_A_SECRET',
  'BEGIN PRIVATE',
];

const started: http.Server[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const server = started.pop();
    if (!server) {
      continue;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        resolve(addr.port);
        return;
      }
      reject(new Error('no port'));
    });
  });
}

async function request(
  port: number,
  urlPath: string,
  method = 'GET',
): Promise<{ status: number; contentType: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function envForStart(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    }
  }
  return env;
}

function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (buf: Buffer) => {
      out += buf.toString('utf8');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${command} ${args.join(' ')} timed out. output:\n${out}`));
    }, 20_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

describe('AIS entry (npm start / server.ts)', () => {
  it('declares npm start as tsx server.ts and points options at the repo index.html', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.start).toBe('tsx server.ts');
    const options = createAisStartOptions(REPO_ROOT);
    expect(options.publicIndexPath).toBe(aisPublicIndexPath(REPO_ROOT));
    expect(options.publicIndexPath).toBe(path.join(REPO_ROOT, 'index.html'));
    const html = await fs.readFile(options.publicIndexPath, 'utf8');
    expect(html).toContain('원콜 V2 시험 중입니다');
  });

  it('serves that index.html through startSpikeServer using server.ts options', async () => {
    const previous = {
      FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
      ONCALL_V2_INTERNAL_SECRET: process.env.ONCALL_V2_INTERNAL_SECRET,
      ONCALL_V2_GEMINI_API_KEY: process.env.ONCALL_V2_GEMINI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      API_KEY: process.env.API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GOOGLE_GENAI_API_KEY: process.env.GOOGLE_GENAI_API_KEY,
    };
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = FAKE_SERVICE_ACCOUNT_JSON;
    process.env.ONCALL_V2_INTERNAL_SECRET = FAKE_INTERNAL;
    delete process.env.ONCALL_V2_GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_GENAI_API_KEY;
    try {
      const { server } = await startSpikeServer({
        ...createAisStartOptions(REPO_ROOT),
        listen: false,
      });
      started.push(server);
      const port = await listen(server);
      const res = await request(port, '/');
      expect(res.status).toBe(200);
      expect(res.contentType).toContain('text/html');
      expect(res.body).toContain('원콜 V2 시험 중입니다');
      for (const needle of LEAK_NEEDLES) {
        expect(res.body).not.toContain(needle);
      }
      const denied = await request(port, '/internal/spike/platform');
      expect(denied.status).toBe(404);
      expect(denied.body).not.toContain(FAKE_INTERNAL);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it('exits 1 on npm start when a required secret is missing and does not log present fake values', async () => {
    const { code, out } = await runCommand(
      'npm',
      ['start'],
      envForStart({
        PORT: '8099',
        FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
        ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL,
        ONCALL_V2_GEMINI_API_KEY: FAKE_PREFERRED,
        GEMINI_API_KEY: FAKE_GEMINI,
      }),
    );
    expect(code).toBe(1);
    expect(out).toContain('Missing required secrets: FIREBASE_SERVICE_ACCOUNT_JSON');
    expect(out).not.toContain('ONCALL_V2_INTERNAL_SECRET');
    for (const needle of LEAK_NEEDLES) {
      expect(out).not.toContain(needle);
    }
  });
});
