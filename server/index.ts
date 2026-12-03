import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SystemClock, type Clock } from './adapters/clock.js';
import type { AppDeps } from './api/deps.js';
import { createApp } from './app.js';
import {
  assertRequiredSecretsOrExit,
  REQUIRED_SECRETS_S0_1,
  type EnvMap,
} from './config/env.js';
import { createRealDeps } from './lib/realDeps.js';
import { log } from './logger.js';
import { readVersion } from './version.js';

// 게시 진입점(server.ts, 8080)과 겹치지 않게 기본 포트를 다르게 둔다.
export const DEFAULT_PORT = 8081;

export interface StartServerOptions {
  env: EnvMap;
  exit: (code: number) => void;
  port?: number;
  clock?: Clock;
  sink?: (line: string) => void;
  versionPath?: string;
  /** 없으면 환경 변수로 운영 의존성(Firebase Admin, 내부 비밀)을 만든다. 테스트가 모의 값을 넣을 때 쓴다. */
  deps?: AppDeps;
}

function resolvePort(env: EnvMap, port: number | undefined): number {
  if (port !== undefined) {
    return port;
  }
  const parsed = Number.parseInt(env.PORT ?? '', 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : DEFAULT_PORT;
}

/**
 * 필수 비밀이 없으면 listen 전에 exit(1)하고 undefined를 돌려준다(fail-closed).
 */
export async function startServer(options: StartServerOptions): Promise<Server | undefined> {
  const { env, exit, clock, sink } = options;
  const logOptions = { clock, sink };
  // 비밀 검사 전에 읽는다. 실패 로그에도 어떤 빌드인지 남기기 위해서다(readVersion은 던지지 않는다).
  const version = readVersion(options.versionPath);

  let failed = false;
  assertRequiredSecretsOrExit(
    env,
    REQUIRED_SECRETS_S0_1,
    (code) => {
      failed = true;
      exit(code);
    },
    (message) => log({ stage: 'boot', status: 'error', extra: { message, version } }, logOptions),
  );
  if (failed) {
    return undefined;
  }

  // 운영 의존성은 여기서 만든다(import 때는 만들지 않는다). Firebase 자체는 첫 사용 때 초기화된다.
  const deps = options.deps ?? createRealDeps(env, clock ?? new SystemClock(), sink);
  const app = createApp({ version, deps });
  const port = resolvePort(env, options.port);

  const server = await new Promise<Server>((resolve, reject) => {
    const listening = app.listen(port, () => {
      listening.off('error', reject);
      resolve(listening);
    });
    listening.once('error', reject);
  });

  log({ stage: 'boot', status: 'ok', extra: { version } }, logOptions);
  return server;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  const clock = new SystemClock();
  const exit = (code: number): void => process.exit(code);
  startServer({ env: process.env, exit, clock }).catch((error: unknown) => {
    log(
      {
        stage: 'boot',
        status: 'error',
        extra: { message: error instanceof Error ? error.message : 'listen failed', version: readVersion() },
      },
      { clock },
    );
    exit(1);
  });
}
