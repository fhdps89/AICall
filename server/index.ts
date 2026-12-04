import type { Server } from 'node:http';
import type { Express } from 'express';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SystemClock, type Clock } from './adapters/clock.js';
import { createGoogleDriveStore, probeDriveAuth } from './adapters/drive/createDriveStore.js';
import type { DriveStore } from './adapters/drive/types.js';
import type { AppDeps } from './api/deps.js';
import { createApp, createCallService } from './app.js';
import type { CallService } from './modules/call/callService.js';
import {
  assertEncoderAvailableOrExit,
  assertRequiredSecretsOrExit,
  REQUIRED_SECRETS_V2_STARTUP,
  type EnvMap,
} from './config/env.js';
import { probeEncoders, type EncoderAvailability } from './lib/audio/encodeMp3.js';
import { createRealDeps } from './lib/realDeps.js';
import { attachCallWebSocket } from './modules/call/wsProxy.js';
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
  /** 없으면 환경 변수의 드라이브 비밀 3개로 Google Drive 어댑터를 만든다. 테스트·smoke가 모의 드라이브를 넣을 때 쓴다(`deps`가 있으면 그 `deps.drive`가 우선). */
  drive?: DriveStore;
  /** 없으면 실제로 ffmpeg·lamejs를 확인한다. 시험이 "인코더 없음"을 흉내 낼 때 넣는다. */
  encoders?: EncoderAvailability;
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
 * 드라이브 비밀 3개(S1-4)와 VAPID 3개(S5-1)는 이 새 서버 경로에서만 필수다. 게시 진입점(루트 server.ts)과 공용 `server/config/env.ts`의 S0-1 목록은 바꾸지 않는다.
 * 비밀이 있어도 갱신 토큰이 거부되면(`about.get` 확인) 기동을 거부한다. 일시 장애는 기동을 막지 않는다.
 */
/** 기동 검사를 통과한 새 서버 구성(아직 listen 전). 게시 진입점(루트 `server.ts`)이 화면과 함께 묶을 때 쓴다. */
export interface PreparedServer {
  app: Express;
  deps: AppDeps;
  callService: CallService | undefined;
  version: string;
}

/**
 * 기동 검사(필수 비밀·인코더·드라이브 인증)를 하고 앱을 만든다. listen은 하지 않는다.
 * 검사에 실패하면 `exit(1)`을 부르고 undefined를 돌려준다. 게시 진입점은 끝내지 않는 `exit`를 넘겨 실패를 받아 시험 안내로 남는다.
 */
export async function prepareServer(options: StartServerOptions): Promise<PreparedServer | undefined> {
  const { env, exit, clock, sink } = options;
  const logOptions = { clock, sink };
  // 비밀 검사 전에 읽는다. 실패 로그에도 어떤 빌드인지 남기기 위해서다(readVersion은 던지지 않는다).
  const version = readVersion(options.versionPath);

  let failed = false;
  assertRequiredSecretsOrExit(
    env,
    REQUIRED_SECRETS_V2_STARTUP,
    (code) => {
      failed = true;
      exit(code);
    },
    (message) => log({ stage: 'boot', status: 'error', extra: { message, version } }, logOptions),
  );
  if (failed) {
    return undefined;
  }

  // 녹음 인코더(ffmpeg 또는 lamejs)가 하나도 없으면 listen 전에 거부한다(S3-1).
  assertEncoderAvailableOrExit(
    options.encoders ?? probeEncoders(),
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
  const effectiveClock = clock ?? new SystemClock();
  const deps = options.deps ?? createRealDeps(env, effectiveClock, sink, options.drive ?? createGoogleDriveStore(env, effectiveClock));
  if ((await probeDriveAuth(deps.drive)) === 'auth_failed') {
    log({ stage: 'boot', status: 'error', extra: { message: 'DRIVE_AUTH_FAILED: drive credentials were rejected', version } }, logOptions);
    exit(1);
    return undefined;
  }
  // 통화 서비스는 HTTP(API-10)와 WS(API-11)가 같은 인스턴스를 쓴다.
  const callService = createCallService(deps);
  const app = createApp({ version, deps, ...(callService ? { callService } : {}) });
  return { app, deps, callService, version };
}

export async function startServer(options: StartServerOptions): Promise<Server | undefined> {
  const prepared = await prepareServer(options);
  if (!prepared) {
    return undefined;
  }
  const { app, deps, callService, version } = prepared;
  const logOptions = { clock: options.clock, sink: options.sink };
  const port = resolvePort(options.env, options.port);

  const server = await new Promise<Server>((resolve, reject) => {
    const listening = app.listen(port, () => {
      listening.off('error', reject);
      resolve(listening);
    });
    listening.once('error', reject);
  });

  if (callService) {
    attachCallWebSocket(server, deps, callService);
  }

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
