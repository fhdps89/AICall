import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Timestamp } from 'firebase-admin/firestore';
import type { Express } from 'express';
import { FixedClock } from '../../server/adapters/clock.js';
import { createApp } from '../../server/app.js';
import { InMemoryDb } from '../../server/lib/inMemoryDb.js';
import { MeteredDb, RequestMeter, createValidated } from '../../server/lib/firestore.js';
import { kstDate } from '../../server/lib/kstDate.js';
import { AccountSchema } from '../../server/lib/schema/index.js';
import type { Account } from '../../shared/types/entities.js';

/**
 * S1-2 기본 골격(§2.3). 미래 단계의 모의 어댑터(drive, live, llm, stt, tts, push)는 도입 단계에서 하나씩 더한다.
 */
export interface AuthedRequest {
  get(path: string, init?: RequestInit): Promise<Response>;
  post(path: string, body?: unknown, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export interface TestEnv {
  clock: FixedClock;
  /** InMemoryDb를 meter로 감싼 Db. 읽기·쓰기가 meter에 센다. */
  db: MeteredDb;
  /** db가 감싸고 있는 저장소. 쓰기 기록(writes) 확인용으로 남겨 둔다(쓰기 로그 검사에 필요). 문서 검사에도 쓰며 meter에 세지 않는다. 앱은 요청마다 자체 meter를 쓴다. */
  store: InMemoryDb;
  meter: RequestMeter;
  app: Express;
  seedAccount(overrides?: Partial<Account>): Promise<Account>;
  authedRequest(uid: string): Promise<AuthedRequest>;
}

const DEFAULT_NOW = '2026-12-03T00:00:00.000Z';

// TODO(S1-3): 실제 세션 쿠키·CSRF 규약이 정해지면 바꾼다. 그때까지는 서버가 인식하지 않는 자리 표시 값이다.
const PLACEHOLDER_SESSION_COOKIE = (uid: string): string => `onecall_session=test-${uid}`;
const PLACEHOLDER_CSRF_TOKEN = 'test-csrf';

export function createTestEnv(options: { now?: Date | number | string } = {}): TestEnv {
  const clock = new FixedClock(options.now ?? DEFAULT_NOW);
  const store = new InMemoryDb();
  // 시딩과 일반 쓰기가 막히지 않게 POST로 시작한다. GET 차단을 확인하려면 meter.method를 바꾼다.
  const meter = new RequestMeter('POST');
  const db = new MeteredDb(store, meter);
  const app = createApp({ version: 'test', requestMeter: { clock } });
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

  async function authedRequest(uid: string): Promise<AuthedRequest> {
    const server: Server = await new Promise((resolve, reject) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
      listening.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = (extra?: RequestInit['headers']): Headers => {
      const merged = new Headers(extra);
      merged.set('Cookie', PLACEHOLDER_SESSION_COOKIE(uid));
      merged.set('X-CSRF-Token', PLACEHOLDER_CSRF_TOKEN);
      return merged;
    };
    return {
      get: (path, init) => fetch(`${baseUrl}${path}`, { ...init, method: 'GET', headers: headers(init?.headers) }),
      post: (path, body, init) => {
        const requestHeaders = headers(init?.headers);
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
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    };
  }

  return { clock, db, store, meter, app, seedAccount, authedRequest };
}
