import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { prepareServer, type PreparedServer, type StartServerOptions } from './server/index.js';
import { log } from './server/logger.js';
import { attachCallWebSocket } from './server/modules/call/wsProxy.js';
import { CALL_WS_PATH } from './shared/types/ws.js';
import { startSpikeServer } from './spikes/s0-1/main.js';

// 게시 진입점(AIS `npm start` = `tsx server.ts`).
// 새 서버(server/index.ts)가 기동 검사를 통과하고 화면 빌드(publish/client)가 있으면: 화면 + /api + /ws/call + /internal(새 서버) + /internal/spike(비밀 필요)를 한 포트에서 낸다.
// 둘 중 하나라도 안 되면: 지금까지처럼 시험 안내(루트 index.html)와 비밀이 필요한 스파이크 경로만 낸다. 드라이브·VAPID 비밀이 없어도 프로세스는 끝내지 않는다.

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 게시용 화면 빌드 폴더(저장소에 커밋한다). `npm run build:client:publish`가 만든다. dist/는 gitignore라 게시본에 없다. */
export const PUBLISH_CLIENT_REL = path.join('publish', 'client');

export type PublishMode = 'v2' | 'notice';

export function aisPublicIndexPath(here = HERE): string {
  return path.join(here, 'index.html');
}

export function createAisStartOptions(here = HERE): { publicIndexPath: string } {
  return { publicIndexPath: aisPublicIndexPath(here) };
}

export function publishClientDir(here = HERE): string {
  return path.join(here, PUBLISH_CLIENT_REL);
}

/** 화면 빌드가 쓸 수 있는지(index.html과 assets 폴더). */
export function hasClientBuild(clientDir: string): boolean {
  return existsSync(path.join(clientDir, 'index.html')) && existsSync(path.join(clientDir, 'assets'));
}

function startsWithSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** 스파이크(S0) 경로. 스파이크 앱이 X-Internal-Secret을 검사하고 없거나 틀리면 404다. */
export function isSpikePath(pathname: string): boolean {
  return startsWithSegment(pathname, '/internal/spike');
}

/** 화면 index.html을 돌려주면 안 되는 서버 경로. */
function isServerPath(pathname: string): boolean {
  return ['/api', '/internal', '/ws'].some((prefix) => startsWithSegment(pathname, prefix));
}

/** 화면 파일·SPA 경로·새 서버 앱을 묶는다. 스파이크 경로는 이 앱에 오기 전에 갈라진다. */
export function createPublishApp(clientDir: string, v2App: Express): Express {
  const app = express();
  app.disable('x-powered-by');
  const indexPath = path.join(clientDir, 'index.html');
  app.use(
    express.static(clientDir, {
      index: false,
      redirect: false,
      setHeaders: (res, filePath) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const rel = path.relative(clientDir, filePath).split(path.sep).join('/');
        // 해시가 붙은 번들만 오래 캐시한다. sw.js·manifest·index는 새 게시를 바로 받게 한다.
        res.setHeader('Cache-Control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }),
  );
  // SPA 경로(/, /login, /call, /lecture/:date 등)는 화면 index.html. 확장자가 있는 경로(없는 번들 파일)는 404로 둔다.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || isServerPath(req.path) || path.extname(req.path) !== '') {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(indexPath, (error) => {
      if (error) next(error);
    });
  });
  app.use(v2App);
  app.use((_req: Request, res: Response) => {
    res.status(404).end();
  });
  return app;
}

export interface PublishEntryOptions {
  /** 기본 process.env. 스파이크 앱은 지금처럼 process.env를 읽는다. */
  env?: NodeJS.ProcessEnv;
  here?: string;
  clientDir?: string;
  /** 시험이 모의 의존성을 넣을 때 쓴다. */
  v2?: Pick<StartServerOptions, 'deps' | 'drive' | 'encoders' | 'clock' | 'sink' | 'versionPath'>;
  listen?: boolean;
}

export interface PublishEntry {
  mode: PublishMode;
  /** notice일 때 이유(`client_build_missing` | `v2_startup_failed`). 비밀 이름은 새 서버 기동 로그에만 남는다. */
  reason?: string;
  server: http.Server;
  port: number;
}

async function tryPrepareV2(env: NodeJS.ProcessEnv, overrides: PublishEntryOptions['v2']): Promise<PreparedServer | undefined> {
  try {
    // exit는 끝내지 않는다: 실패하면 undefined를 받고 시험 안내로 남는다.
    return await prepareServer({ env, exit: () => undefined, ...(overrides ?? {}) });
  } catch (error) {
    log(
      { stage: 'publish_boot', status: 'error', extra: { message: error instanceof Error ? error.name : 'prepare_failed' } },
      { clock: overrides?.clock, sink: overrides?.sink },
    );
    return undefined;
  }
}

export async function startPublishEntry(options: PublishEntryOptions = {}): Promise<PublishEntry> {
  const env = options.env ?? process.env;
  const here = options.here ?? HERE;
  const clientDir = options.clientDir ?? publishClientDir(here);
  const logOptions = { clock: options.v2?.clock, sink: options.v2?.sink };

  let reason: string | undefined;
  let prepared: PreparedServer | undefined;
  if (!hasClientBuild(clientDir)) {
    reason = 'client_build_missing';
  } else {
    prepared = await tryPrepareV2(env, options.v2);
    if (!prepared) reason = 'v2_startup_failed';
  }

  if (!prepared) {
    log({ stage: 'publish_boot', status: 'ok', extra: { mode: 'notice', reason } }, logOptions);
    const { server, port } = await startSpikeServer({
      ...createAisStartOptions(here),
      ...(options.listen === false ? { listen: false } : {}),
    });
    return { mode: 'notice', ...(reason ? { reason } : {}), server, port };
  }

  // 스파이크 경로는 비밀 검사를 그대로 두려고 스파이크 서버(listen 안 함)에 넘긴다. 시험 안내 index는 붙이지 않는다.
  const spike = await startSpikeServer({ listen: false });
  const publishApp = createPublishApp(clientDir, prepared.app);
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (isSpikePath(pathname)) {
      spike.server.emit('request', req, res);
      return;
    }
    publishApp(req, res);
  });

  // WS: /ws/call은 새 서버, 나머지(스파이크 echo·live relay, 비밀 필요)는 스파이크 서버가 처리하고 모르는 경로는 404로 끊는다.
  const v2Upgrades = new EventEmitter();
  if (prepared.callService) {
    attachCallWebSocket(v2Upgrades as unknown as http.Server, prepared.deps, prepared.callService);
  }
  server.on('upgrade', (req: http.IncomingMessage, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname === CALL_WS_PATH && v2Upgrades.listenerCount('upgrade') > 0) {
      v2Upgrades.emit('upgrade', req, socket, head);
      return;
    }
    spike.server.emit('upgrade', req, socket, head);
  });

  const port = Number(env.PORT ?? 8080);
  if (options.listen !== false) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });
  }
  log({ stage: 'publish_boot', status: 'ok', extra: { mode: 'v2', version: prepared.version } }, logOptions);
  return { mode: 'v2', server, port };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  void startPublishEntry();
}
