import { Readable } from 'node:stream';
import { DriveStoreError } from '../../server/adapters/drive/types.js';
import { MockDriveStore } from '../../server/adapters/mock/mockDriveStore.js';
import { createTestEnv, type TestEnv } from './createTestEnv.js';
import { clientFor } from './endFixtures.js';
import { FAKE_AUDIO, makeDrive, seedUploadedLecture } from './mediaFixtures.js';

/** S4-3 시험의 기본 날짜·시각(KST 2026-12-03 10:00). */
export const LECTURE_DATE = '2026-12-03';
export const LECTURE_NOW = '2026-12-03T01:00:00.000Z';

export type ReadFailure = 'ok' | 'http_500' | 'timeout' | 'not_206' | 'auth_401';

/** 업로드는 정상, 재생 Range 읽기만 `failure`대로 실패하는 모의 드라이브(어떤 로컬 경로든 FAKE_AUDIO). */
export class FailingReadDrive extends MockDriveStore {
  failure: ReadFailure = 'ok';
  reads = 0;
  constructor() {
    super({ readFile: async () => FAKE_AUDIO });
  }
  async readRange(...args: Parameters<MockDriveStore['readRange']>): ReturnType<MockDriveStore['readRange']> {
    this.reads += 1;
    switch (this.failure) {
      case 'http_500':
        throw new DriveStoreError('api_error', 500, 'mock drive 500');
      case 'timeout': {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        throw error;
      }
      case 'auth_401':
        throw new DriveStoreError('auth_failed', 401, 'mock drive 401');
      case 'not_206':
        return { status: 200, body: Readable.from([FAKE_AUDIO]), headers: {} };
      default:
        return super.readRange(...args);
    }
  }
}

export interface LectureSetup {
  env: TestEnv;
  uid: string;
  fileId: string;
}

/** 계정 + 업로드·검증까지 끝난(`playable=true`) 그날 강의. */
export async function setupUploadedLecture(envs: TestEnv[], drive: MockDriveStore = makeDrive()): Promise<LectureSetup> {
  const env = createTestEnv({ now: LECTURE_NOW, drive });
  envs.push(env);
  const uid = 'lecture-user-1';
  const result = await seedUploadedLecture(env, uid, LECTURE_DATE);
  return { env, uid, fileId: result.fileId };
}

/** 저장소 전체(경로·내용) 스냅샷. 쓰기 0 비교용. */
export function storeSnapshot(env: TestEnv): string {
  return JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]));
}

export async function getBytes(env: TestEnv, uid: string, path: string, headers: Record<string, string> = {}) {
  const client = await clientFor(env, uid);
  const response = await client.get(path, { headers });
  return { response, body: Buffer.from(await response.arrayBuffer()) };
}

export const lastRequestLog = (env: TestEnv): Record<string, unknown> => env.requestLogs().at(-1) as Record<string, unknown>;
