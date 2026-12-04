import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../../server/adapters/mock/fixedClock.js';
import { createApp } from '../../../server/app.js';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { REQUIRED_SECRETS_DRIVE, REQUIRED_SECRETS_S0_1 } from '../../../server/config/env.js';
import { DEFAULT_PORT, startServer } from '../../../server/index.js';
import { defaultVersionPath, readVersion } from '../../../server/version.js';

const FAKE_SA_VALUE = 'FAKE_FIREBASE_SERVICE_ACCOUNT_JSON_VALUE';
const FAKE_INTERNAL_VALUE = 'FAKE_INTERNAL_SECRET_VALUE_32_BYTES_MIN';
const FAKE_DRIVE_VALUES = {
  ONCALL_V2_DRIVE_CLIENT_ID: 'FAKE_DRIVE_CLIENT_ID_VALUE',
  ONCALL_V2_DRIVE_CLIENT_SECRET: 'FAKE_DRIVE_CLIENT_SECRET_VALUE',
  ONCALL_V2_DRIVE_REFRESH_TOKEN: 'FAKE_DRIVE_REFRESH_TOKEN_VALUE',
};

// S5-1부터 새 서버 기동 필수(가짜 값, 실제 키 아님).
const FAKE_VAPID_VALUES = {
  ONCALL_V2_VAPID_PUBLIC_KEY: 'FAKE_VAPID_PUBLIC_KEY_VALUE',
  ONCALL_V2_VAPID_PRIVATE_KEY: 'FAKE_VAPID_PRIVATE_KEY_VALUE',
  ONCALL_V2_VAPID_SUBJECT: 'mailto:fake-ops@example.test',
};

let tmpDir: string;
const servers: Server[] = [];

function listen(app: ReturnType<typeof createApp>): Promise<Server> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
    servers.push(server);
  });
}

function baseUrl(server: Server): string {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aicall-health-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('server/version', () => {
  it('reads and trims version.txt', () => {
    const file = path.join(tmpDir, 'version.txt');
    writeFileSync(file, 'abc1234\n');
    expect(readVersion(file)).toBe('abc1234');
  });

  it('returns "unknown" for missing, empty, whitespace-only or unreadable files', () => {
    expect(readVersion(path.join(tmpDir, 'missing.txt'))).toBe('unknown');
    const empty = path.join(tmpDir, 'empty.txt');
    writeFileSync(empty, '');
    expect(readVersion(empty)).toBe('unknown');
    const blank = path.join(tmpDir, 'blank.txt');
    writeFileSync(blank, ' \n\t\n');
    expect(readVersion(blank)).toBe('unknown');
    expect(readVersion(tmpDir)).toBe('unknown'); // 디렉터리라 읽기 실패
  });

  it('resolves the repo-root version.txt from both server/ (tsx) and dist/server/ (build) layouts', () => {
    const root = path.join(tmpDir, 'repo');
    mkdirSync(path.join(root, 'server'), { recursive: true });
    mkdirSync(path.join(root, 'dist', 'server', 'lib'), { recursive: true });
    writeFileSync(path.join(root, 'package.json'), '{}');
    const expected = path.join(root, 'version.txt');

    expect(defaultVersionPath(path.join(root, 'server'))).toBe(expected);
    expect(defaultVersionPath(path.join(root, 'dist', 'server'))).toBe(expected);
    expect(defaultVersionPath(path.join(root, 'dist', 'server', 'lib'))).toBe(expected);
  });

  it('default path points at the real repo-root version.txt', () => {
    expect(path.basename(defaultVersionPath())).toBe('version.txt');
    expect(readVersion()).not.toBe('');
  });
});

describe('server/api/health', () => {
  it('GET /api/health returns the version from version.txt', async () => {
    const file = path.join(tmpDir, 'version.txt');
    writeFileSync(file, 'a1b2c3d\n');
    const server = await listen(createApp({ version: readVersion(file) }));

    const response = await fetch(`${baseUrl(server)}/api/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ ok: true, status: 'ok', version: 'a1b2c3d' });
  });

  it('missing version.txt gives "unknown" and the app still starts', async () => {
    const server = await listen(createApp({ version: readVersion(path.join(tmpDir, 'nope.txt')) }));
    const body = (await (await fetch(`${baseUrl(server)}/api/health`)).json()) as { version: string };
    expect(body.version).toBe('unknown');
  });

  it('empty version.txt gives "unknown"', async () => {
    const file = path.join(tmpDir, 'version.txt');
    writeFileSync(file, '');
    const server = await listen(createApp({ version: readVersion(file) }));
    const body = (await (await fetch(`${baseUrl(server)}/api/health`)).json()) as { version: string };
    expect(body.version).toBe('unknown');
  });

  it('is read-only: POST/PUT/DELETE are not handled, HEAD has no body and repeated GET is stable', async () => {
    const server = await listen(createApp({ version: 'v1' }));
    const url = `${baseUrl(server)}/api/health`;

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await fetch(url, { method, body: method === 'POST' ? '{}' : undefined });
      expect([404, 405]).toContain(response.status);
    }
    const head = await fetch(url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    const first = await (await fetch(url)).text();
    const second = await (await fetch(url)).text();
    expect(second).toBe(first);
  });
});

describe('server/index startServer', () => {
  const env = {
    FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_VALUE,
    ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_VALUE,
    ...FAKE_DRIVE_VALUES,
    ...FAKE_VAPID_VALUES,
  };

  it('exits 1 without listening when required secrets are missing and logs only names', async () => {
    const versionFile = path.join(tmpDir, 'version.txt');
    writeFileSync(versionFile, 'cafe123\n');
    const lines: string[] = [];
    const exit = vi.fn();
    const server = await startServer({
      env: { FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_VALUE },
      exit,
      port: 0,
      clock: new FixedClock('2026-12-03T00:00:00Z'),
      sink: (line) => lines.push(line),
      versionPath: versionFile,
    });

    expect(server).toBeUndefined();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines).toHaveLength(1);
    const line = lines[0] as string;
    expect(line).toContain('ONCALL_V2_INTERNAL_SECRET');
    expect(line).not.toContain(FAKE_SA_VALUE);
    expect(line).not.toContain(FAKE_INTERNAL_VALUE);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.stage).toBe('boot');
    expect(parsed.status).toBe('error');
    expect(parsed.version).toBe('cafe123');
  });

  it('fails closed with every required secret name when env is empty', async () => {
    const lines: string[] = [];
    const exit = vi.fn();
    const server = await startServer({ env: {}, exit, port: 0, sink: (l) => lines.push(l) });
    expect(server).toBeUndefined();
    expect(exit).toHaveBeenCalledWith(1);
    for (const name of [...REQUIRED_SECRETS_S0_1, ...REQUIRED_SECRETS_DRIVE]) {
      expect(lines.join('\n')).toContain(name);
    }
  });

  it('S1-4: refuses to start when a drive secret is missing, logging only the names', async () => {
    const lines: string[] = [];
    const exit = vi.fn();
    const server = await startServer({
      env: { FIREBASE_SERVICE_ACCOUNT_JSON: FAKE_SA_VALUE, ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_VALUE, ONCALL_V2_DRIVE_CLIENT_ID: FAKE_DRIVE_VALUES.ONCALL_V2_DRIVE_CLIENT_ID },
      exit,
      port: 0,
      sink: (line) => lines.push(line),
      drive: new MockDriveStore(),
    });
    expect(server).toBeUndefined();
    expect(exit).toHaveBeenCalledWith(1);
    const text = lines.join('\n');
    expect(text).toContain('ONCALL_V2_DRIVE_CLIENT_SECRET');
    expect(text).toContain('ONCALL_V2_DRIVE_REFRESH_TOKEN');
    expect(text).not.toContain('ONCALL_V2_DRIVE_CLIENT_ID,');
    for (const value of [FAKE_SA_VALUE, FAKE_INTERNAL_VALUE, ...Object.values(FAKE_DRIVE_VALUES)]) {
      expect(text).not.toContain(value);
    }
  });

  it('S1-4: refuses to start when the drive refresh token is rejected, but not on a transient drive error', async () => {
    const lines: string[] = [];
    const exit = vi.fn();
    const rejected = new MockDriveStore({ quotaError: 401 });
    expect(await startServer({ env, exit, port: 0, sink: (line) => lines.push(line), drive: rejected })).toBeUndefined();
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines.join('\n')).toContain('DRIVE_AUTH_FAILED');
    for (const value of Object.values(FAKE_DRIVE_VALUES)) {
      expect(lines.join('\n')).not.toContain(value);
    }

    const busy = new MockDriveStore({ quotaError: 429 });
    const exitBusy = vi.fn();
    const server = await startServer({ env, exit: exitBusy, port: 0, sink: () => undefined, drive: busy });
    expect(server).toBeDefined();
    servers.push(server as Server);
    expect(exitBusy).not.toHaveBeenCalled();
  });

  it('listens with FAKE secrets, serves /api/health and logs a boot line with the version', async () => {
    const file = path.join(tmpDir, 'version.txt');
    writeFileSync(file, 'deadbee\n');
    const lines: string[] = [];
    const exit = vi.fn();
    const server = await startServer({
      env,
      exit,
      port: 0,
      clock: new FixedClock('2026-12-03T00:00:00Z'),
      sink: (line) => lines.push(line),
      versionPath: file,
      drive: new MockDriveStore(),
    });
    expect(server).toBeDefined();
    servers.push(server as Server);

    expect(exit).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      ts: '2026-12-03T00:00:00.000Z',
      call_id: null,
      account_kind: null,
      stage: 'boot',
      status: 'ok',
      latency_ms: null,
      cost_usd: null,
      version: 'deadbee',
    });
    const body = (await (await fetch(`${baseUrl(server as Server)}/api/health`)).json()) as {
      version: string;
    };
    expect(body.version).toBe('deadbee');
  });

  it('uses env.PORT when no port option is given and defaults to 8081 (not 8080)', async () => {
    expect(DEFAULT_PORT).toBe(8081);
    const server = await startServer({
      env: { ...env, PORT: '0' },
      exit: vi.fn(),
      sink: () => undefined,
      drive: new MockDriveStore(),
    });
    servers.push(server as Server);
    expect((server?.address() as AddressInfo).port).toBeGreaterThan(0);
  });
});
