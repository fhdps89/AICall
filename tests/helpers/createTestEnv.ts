import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Timestamp } from 'firebase-admin/firestore';
import type { Express } from 'express';
import { FixedClock } from '../../server/adapters/clock.js';
import { MockAuth } from '../../server/adapters/mock/mockAuth.js';
import { MockDriveStore } from '../../server/adapters/mock/mockDriveStore.js';
import { MockLiveEngine, type MockLiveEngineOptions } from '../../server/adapters/mock/mockLiveEngine.js';
import { MockLlm } from '../../server/adapters/mock/mockLlm.js';
import { MockPushSender } from '../../server/adapters/mock/mockPushSender.js';
import { MockStt } from '../../server/adapters/mock/mockStt.js';
import { MockTts } from '../../server/adapters/mock/mockTts.js';
import { lectureRunnerDeps } from '../../server/api/lectureDeps.js';
import type { LectureEngineDeps } from '../../server/api/deps.js';
import type { LectureRunnerDeps } from '../../server/modules/lecture/runner.js';
import { makeLectureLlm } from './lectureFixtures.js';
import { endProcessorFor } from '../../server/api/endProcessor.js';
import { AudioBufferStore } from '../../server/modules/call/audioBuffer.js';
import type { EndProcessor } from '../../server/modules/call/endCall.js';
import { raiseOpsAlert } from '../../server/internal/opsAlerts.js';
import { DriveAuthGuard } from '../../server/modules/media/authGuard.js';
import type { MediaDeps } from '../../server/modules/media/types.js';
import type { AppDeps } from '../../server/api/deps.js';
import { createApp, createCallService } from '../../server/app.js';
import type { CallService } from '../../server/modules/call/callService.js';
import { attachCallWebSocket } from '../../server/modules/call/wsProxy.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SEC } from '../../server/config/session.js';
import { InMemoryDb } from '../../server/lib/inMemoryDb.js';
import { MeteredDb, RequestMeter, createValidated } from '../../server/lib/firestore.js';
import { kstDate } from '../../server/lib/kstDate.js';
import { AccountSchema } from '../../server/lib/schema/index.js';
import type { Account } from '../../shared/types/entities.js';

/**
 * 테스트 하네스(§2.3). 모의 인증이 실제 세션 메커니즘(세션 쿠키 + csrf_token 이중 제출)으로 쿠키를 발급한다.
 * 모의 어댑터: auth(S1-3), drive(S1-4, 메모리 Drive. 네트워크를 쓰지 않는다), live·llm(S2-1, 대본형 모의. S5b-1 코치 chatWithTools도 같은 모의), stt(S3-1), tts·강의 llm(S4-1), push(S5-1, 모의 PushSender. 실제 푸시 서비스로 보내지 않는다).
 */
export interface AuthedRequest {
  baseUrl: string;
  get(path: string, init?: RequestInit): Promise<Response>;
  post(path: string, body?: unknown, init?: RequestInit): Promise<Response>;
  /** PATCH(S3-2 실수 수정). 쓰기 요청이라 Origin·CSRF 헤더가 POST와 같게 붙는다. */
  patch(path: string, body?: unknown, init?: RequestInit): Promise<Response>;
  /** DELETE(S5b-1 코치 기억 삭제). 쓰기 요청이라 Origin·CSRF 헤더가 붙는다. */
  delete(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export interface AuthedRequestOptions {
  /** 세션 쿠키에 넣을 이메일. 기본은 `${uid}@example.test`. */
  email?: string;
  /** 기본 'valid'(쿠키와 같은 값을 헤더로). 'missing'은 헤더 생략, 그 밖의 문자열은 쿠키와 다른 헤더 값. */
  csrf?: 'valid' | 'missing' | { header: string };
  /** 세션 쿠키 값을 직접 지정(만료·위조 시험). */
  sessionCookie?: string;
  /** 세션 쿠키를 아예 보내지 않는다. */
  noSession?: boolean;
  /** 쓰기 요청에 붙일 Origin. 기본은 허용 Origin. `null`이면 Origin 헤더를 아예 보내지 않는다. */
  origin?: string | null;
}

export interface TestEnv {
  clock: FixedClock;
  /** InMemoryDb를 meter로 감싼 Db. 읽기·쓰기가 meter에 센다. */
  db: MeteredDb;
  /** db가 감싸고 있는 저장소. 쓰기 기록(writes) 확인용으로 남겨 둔다(쓰기 로그 검사에 필요). 문서 검사에도 쓰며 meter에 세지 않는다. 앱은 요청마다 자체 meter를 쓴다. */
  store: InMemoryDb;
  meter: RequestMeter;
  app: Express;
  auth: MockAuth;
  /** 앱이 쓰는 모의 드라이브(S1-4). 파일·폴더를 메모리에 두고 `calls`에 호출을 남긴다. */
  drive: MockDriveStore;
  /** 모의 Live 엔진(S2-1). 통화 한 건당 엔진 하나이므로 이 인스턴스는 한 통화용이고, 더 필요하면 `liveFactory()`로 만든다. */
  live: MockLiveEngine;
  /** 같은 시계를 쓰는 새 모의 Live 엔진. */
  liveFactory(options?: Omit<MockLiveEngineOptions, 'clock'>): MockLiveEngine;
  /** 모의 Llm(S2-1). `countTokens`는 글자 수 기반 결정론적 값, 시험이 `setCountTokens`로 바꾼다. */
  llm: MockLlm;
  /** 모의 VERBATIM STT(S3-1). `calls`에 어댑터가 받은 사용자 PCM이 남는다. */
  stt: MockStt;
  /** 서버 PCM 임시 버퍼(S3-1). 시험마다 새 임시 폴더. */
  audio: AudioBufferStore;
  /** 모의 TTS(S4-1). 기본 길이는 글자 수 / 10초, `configure`로 바꾼다. */
  tts: MockTts;
  /** 강의 대본·퀴즈 모의 LLM(S4-1). 기본은 입력 항목마다 정상 형식 응답. */
  lectureLlm: MockLlm;
  /** 모의 PushSender(S5-1). 기본 201, 구독 주소별 응답·순서 응답을 정한다. `calls`에 발송이 남는다. */
  push: MockPushSender;
  /** 강의 실행기 의존성(같은 db·clock·tts·drive). 모듈 함수를 바로 부를 때 쓴다. */
  lectureDeps(): LectureRunnerDeps;
  /** 종료 처리기(S3-1). 앱·통화 서비스·`reviews/run`이 같은 인스턴스를 쓴다. */
  endProcessor: EndProcessor;
  /** 임시 폴더를 지운다(`afterEach`에서 부른다). */
  dispose(): void;
  /** 통화 서비스(S2-2). 앱(API-10)과 WS(API-11)가 같은 인스턴스를 쓴다. 통화마다 `liveFactory`로 새 모의 엔진을 만든다. */
  calls: CallService;
  /** 통화가 만든 모의 엔진(만든 순서). */
  liveEngines: MockLiveEngine[];
  /** 다음 통화들이 쓸 엔진 연결 대본(통화 하나에 대본 하나씩 앞에서부터 쓴다). */
  queueLiveScripts(...scripts: Array<Omit<MockLiveEngineOptions, 'clock'>>): void;
  /** WS 경로(`/ws/call`)까지 붙인 서버를 띄운다. */
  startServer(): Promise<{ baseUrl: string; wsUrl: string; close(): Promise<void> }>;
  /** 앱이 쓰는 드라이브 인증 차단 상태. */
  driveGuard: DriveAuthGuard;
  /** 미디어 모듈 함수에 바로 넘기는 의존성(같은 db·drive·clock·guard, 경보는 `raiseOpsAlert`로 이 db에 쓴다). */
  mediaDeps(): MediaDeps;
  /** 앱이 남긴 로그 줄(한 줄 JSON). */
  logs: string[];
  internalSecret: string;
  allowedOrigin: string;
  seedAccount(overrides?: Partial<Account>): Promise<Account>;
  authedRequest(uid: string, options?: AuthedRequestOptions): Promise<AuthedRequest>;
  /** 로그인 전(쿠키 없음) 클라이언트. Origin 헤더는 호출마다 직접 준다(기본으로 붙이지 않는다). */
  anonymousRequest(): Promise<AuthedRequest>;
  /** 요청 로그(stage=request)만 파싱해서 돌려준다. */
  requestLogs(): Array<Record<string, unknown>>;
}

const DEFAULT_NOW = '2026-12-03T00:00:00.000Z';

export const TEST_ALLOWED_ORIGIN = 'https://onecall.example.test';
export const TEST_INTERNAL_SECRET = 'FAKE_INTERNAL_SECRET_FOR_TESTS_32_BYTES_MIN';
export const TEST_CSRF_TOKEN = 'test-csrf-token-0123456789abcdef';

export interface TestEnvOptions {
  now?: Date | number | string;
  /** 시험용으로 동작을 바꾼 모의 드라이브(MockDriveStore를 상속). 없으면 기본 모의. */
  drive?: MockDriveStore;
  /** `POST /internal/jobs/media/run` 시간 예산(ms). */
  mediaRunBudgetMs?: number;
  /** 종료 처리 조절값(인코더 선택·마감 대기·동기 예산). */
  endTuning?: NonNullable<AppDeps['endTuning']>;
  /** `GET /api/metrics` 열람 허용 이메일(S3-3). 없으면 미설정(전원 403). */
  metricsAdminEmails?: readonly string[];
  /** 강의 엔진 조절값(S4-1): 시간 예산·동기 예산·크기 상한·인코더. */
  lecture?: Partial<Omit<LectureEngineDeps, 'llm' | 'tts' | 'audioDir'>>;
  /** `POST /internal/jobs/deliveries/run` 시간 예산(ms, S5-1). */
  deliveriesRunBudgetMs?: number;
  /** true면 코치 LLM 의존성을 넣지 않는다(S5b-1, 미설정 503 시험). */
  noCoach?: boolean;
  /** true면 푸시 의존성을 넣지 않는다(미설정 503 시험). */
  noPush?: boolean;
}

/** 시험용 VAPID 공개 키(가짜 값, 실제 키 아님). */
export const TEST_VAPID_PUBLIC_KEY = 'FAKE_VAPID_PUBLIC_KEY_FOR_TESTS';

export function createTestEnv(options: TestEnvOptions = {}): TestEnv {
  const clock = new FixedClock(options.now ?? DEFAULT_NOW);
  const store = new InMemoryDb();
  const auth = new MockAuth(clock);
  const logs: string[] = [];
  const sink = (line: string): void => {
    logs.push(line);
  };
  // 시딩과 일반 쓰기가 막히지 않게 POST로 시작한다. GET 차단을 확인하려면 meter.method를 바꾼다.
  const meter = new RequestMeter('POST');
  const db = new MeteredDb(store, meter);
  const drive = options.drive ?? new MockDriveStore();
  const driveGuard = new DriveAuthGuard();
  const liveFactory = (liveOptions: Omit<MockLiveEngineOptions, 'clock'> = {}): MockLiveEngine =>
    new MockLiveEngine({ clock, ...liveOptions });
  const live = liveFactory();
  const llm = new MockLlm();
  const stt = new MockStt();
  const audioDir = mkdtempSync(path.join(tmpdir(), 'onecall-test-pcm-'));
  const audio = new AudioBufferStore(audioDir);
  const tts = new MockTts();
  const lectureLlm = makeLectureLlm();
  const lectureAudioDir = mkdtempSync(path.join(tmpdir(), 'onecall-test-lecture-'));
  const push = new MockPushSender();
  const liveEngines: MockLiveEngine[] = [];
  const liveScripts: Array<Omit<MockLiveEngineOptions, 'clock'>> = [];
  const appDeps: AppDeps = {
    db: store,
    auth,
    clock,
    internalSecret: TEST_INTERNAL_SECRET,
    allowedOrigins: [TEST_ALLOWED_ORIGIN],
    drive,
    driveGuard,
    audio,
    stt,
    reviewLlm: llm,
    lecture: { llm: lectureLlm, tts, audioDir: lectureAudioDir, ...(options.lecture ?? {}) },
    ...(options.endTuning ? { endTuning: options.endTuning } : {}),
    ...(options.metricsAdminEmails ? { metricsAdminEmails: options.metricsAdminEmails } : {}),
    ...(options.mediaRunBudgetMs !== undefined ? { mediaRunBudgetMs: options.mediaRunBudgetMs } : {}),
    ...(options.noCoach ? {} : { coach: { llm } }),
    ...(options.noPush ? {} : { push: { sender: push, vapidPublicKey: TEST_VAPID_PUBLIC_KEY } }),
    ...(options.deliveriesRunBudgetMs !== undefined ? { deliveriesRunBudgetMs: options.deliveriesRunBudgetMs } : {}),
    call: {
      llm,
      createLiveEngine: () => {
        const engine = liveFactory(liveScripts.shift() ?? {});
        liveEngines.push(engine);
        return engine;
      },
      engineName: 'mock-live',
    },
    sink,
  };
  const calls = createCallService(appDeps) as CallService;
  const app = createApp({ version: 'test', requestMeter: { clock, sink }, deps: appDeps, callService: calls });
  const mediaDeps = (): MediaDeps => ({
    db: store,
    drive,
    clock,
    guard: driveGuard,
    raiseAlert: (code, accountKind, detail) => raiseOpsAlert(store, clock, code, accountKind, detail),
    sink,
  });
  const servers: Server[] = [];
  let seeded = 0;

  async function seedAccount(overrides: Partial<Account> = {}): Promise<Account> {
    seeded += 1;
    const now = Timestamp.fromDate(clock.now());
    const uid = overrides.uid ?? `test-uid-${seeded}`;
    const account: Account = {
      uid,
      kind: 'test',
      email: `${uid}@example.test`,
      created_at: now,
      timezone: 'Asia/Seoul',
      recording_consent_at: null,
      recording_consent_version: null,
      active_curriculum: 'us_travel',
      active_curriculum_changed_at: now,
      last_seen_date: kstDate(clock.now()),
      status: 'active',
      ...overrides,
    };
    // 시딩은 계측 밖의 저장소에 직접 검증 생성한다.
    await createValidated(store, AccountSchema, `accounts/${account.uid}`, account);
    return account;
  }

  async function listen(
    makeCookie: () => string | undefined,
    csrf: AuthedRequestOptions['csrf'],
    origin: string | null,
  ): Promise<AuthedRequest> {
    const server: Server = await new Promise((resolve, reject) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
      listening.once('error', reject);
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = (extra?: RequestInit['headers'], mutating = false): Headers => {
      const merged = new Headers(extra);
      const cookies: string[] = [];
      const session = makeCookie();
      if (session !== undefined) {
        cookies.push(`${SESSION_COOKIE_NAME}=${session}`, `${CSRF_COOKIE_NAME}=${TEST_CSRF_TOKEN}`);
      }
      if (cookies.length > 0 && !merged.has('Cookie')) {
        merged.set('Cookie', cookies.join('; '));
      }
      if (mutating && origin !== null && !merged.has('Origin')) {
        merged.set('Origin', origin);
      }
      if (mutating && session !== undefined && csrf !== 'missing') {
        merged.set('X-CSRF-Token', typeof csrf === 'object' ? csrf.header : TEST_CSRF_TOKEN);
      }
      return merged;
    };
    return {
      baseUrl,
      get: (path, init) => fetch(`${baseUrl}${path}`, { ...init, method: 'GET', headers: headers(init?.headers) }),
      post: (path, body, init) => {
        const requestHeaders = headers(init?.headers, true);
        if (body !== undefined) {
          requestHeaders.set('Content-Type', 'application/json');
        }
        return fetch(`${baseUrl}${path}`, {
          ...init,
          method: 'POST',
          headers: requestHeaders,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      },
      patch: (path, body, init) => {
        const requestHeaders = headers(init?.headers, true);
        if (body !== undefined) {
          requestHeaders.set('Content-Type', 'application/json');
        }
        return fetch(`${baseUrl}${path}`, {
          ...init,
          method: 'PATCH',
          headers: requestHeaders,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      },
      delete: (path, init) => fetch(`${baseUrl}${path}`, { ...init, method: 'DELETE', headers: headers(init?.headers, true) }),
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    };
  }

  async function authedRequest(uid: string, requestOptions: AuthedRequestOptions = {}): Promise<AuthedRequest> {
    const email = requestOptions.email ?? `${uid}@example.test`;
    // 요청 시점의 Clock으로 발급한다(시간을 되감거나 앞당긴 뒤에도 같은 하네스를 쓴다).
    const makeCookie = (): string | undefined =>
      requestOptions.noSession
        ? undefined
        : (requestOptions.sessionCookie ?? auth.issueSessionCookie({ uid, email }, SESSION_MAX_AGE_SEC * 1000));
    return listen(makeCookie, requestOptions.csrf ?? 'valid', requestOptions.origin === undefined ? TEST_ALLOWED_ORIGIN : requestOptions.origin);
  }

  async function anonymousRequest(): Promise<AuthedRequest> {
    return listen(() => undefined, 'missing', null);
  }

  async function startServer(): Promise<{ baseUrl: string; wsUrl: string; close(): Promise<void> }> {
    const server = createServer(app);
    attachCallWebSocket(server, appDeps, calls);
    await new Promise<void>((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => resolve());
      server.once('error', reject);
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  }

  function requestLogs(): Array<Record<string, unknown>> {
    return logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry.stage === 'request');
  }

  return {
    clock,
    db,
    store,
    meter,
    app,
    auth,
    drive,
    live,
    liveFactory,
    llm,
    stt,
    audio,
    endProcessor: endProcessorFor(appDeps) as EndProcessor,
    tts,
    lectureLlm,
    push,
    lectureDeps: () => lectureRunnerDeps(appDeps, store) as LectureRunnerDeps,
    dispose: () => {
      rmSync(audioDir, { recursive: true, force: true });
      rmSync(lectureAudioDir, { recursive: true, force: true });
    },
    calls,
    liveEngines,
    queueLiveScripts: (...scripts) => {
      liveScripts.push(...scripts);
    },
    startServer,
    driveGuard,
    mediaDeps,
    logs,
    internalSecret: TEST_INTERNAL_SECRET,
    allowedOrigin: TEST_ALLOWED_ORIGIN,
    seedAccount,
    authedRequest,
    anonymousRequest,
    requestLogs,
  };
}
