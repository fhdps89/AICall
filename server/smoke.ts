import type { AddressInfo } from 'node:net';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MockDriveStore } from './adapters/mock/mockDriveStore.js';
import { log } from './logger.js';

// 빌드된 dist/server/ 안의 모든 .js를 import해 보고(깨진 import·즉시 부작용 검출), 가짜 env로 기동한 뒤 /api/health를 확인한다.
const FAKE_ENV = {
  FIREBASE_SERVICE_ACCOUNT_JSON: 'FAKE_FIREBASE_SERVICE_ACCOUNT_JSON',
  ONCALL_V2_INTERNAL_SECRET: 'FAKE_ONCALL_V2_INTERNAL_SECRET_32_BYTES_MIN',
  ONCALL_V2_DRIVE_CLIENT_ID: 'FAKE_DRIVE_CLIENT_ID',
  ONCALL_V2_DRIVE_CLIENT_SECRET: 'FAKE_DRIVE_CLIENT_SECRET',
  ONCALL_V2_DRIVE_REFRESH_TOKEN: 'FAKE_DRIVE_REFRESH_TOKEN',
  ONCALL_V2_VAPID_PUBLIC_KEY: 'FAKE_VAPID_PUBLIC_KEY',
  ONCALL_V2_VAPID_PRIVATE_KEY: 'FAKE_VAPID_PRIVATE_KEY',
  ONCALL_V2_VAPID_SUBJECT: 'mailto:fake-ops@example.test',
};

function listModuleFiles(dir: string, selfPath: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listModuleFiles(full, selfPath));
    } else if (entry.isFile() && entry.name.endsWith('.js') && full !== selfPath) {
      files.push(full);
    }
  }
  return files.sort();
}

async function main(): Promise<void> {
  const selfPath = fileURLToPath(import.meta.url);
  const serverDir = path.dirname(selfPath);

  const modules = listModuleFiles(serverDir, selfPath);
  for (const file of modules) {
    await import(pathToFileURL(file).href);
  }

  const { startServer } = await import('./index.js');
  let exitCode: number | undefined;
  const server = await startServer({
    env: { ...FAKE_ENV },
    // 가짜 비밀로 진짜 드라이브에 나가지 않도록 모의 드라이브를 넣는다(네트워크 없음).
    drive: new MockDriveStore(),
    exit: (code) => {
      exitCode = code;
    },
    port: 0,
  });
  if (!server || exitCode !== undefined) {
    throw new Error('startServer did not listen');
  }

  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    const body = (await response.json()) as { version?: unknown };
    if (response.status !== 200 || typeof body.version !== 'string' || body.version.length === 0) {
      throw new Error(`unexpected health response: ${response.status}`);
    }
    log({ stage: 'smoke', status: 'ok', extra: { modules: modules.length, version: body.version } });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    log({
      stage: 'smoke',
      status: 'error',
      extra: { message: error instanceof Error ? error.message : 'smoke failed' },
    });
    process.exit(1);
  },
);
