import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestEnv } from '../../helpers/createTestEnv.js';
import { closeAll } from '../../helpers/endFixtures.js';
import {
  FailingReadDrive,
  getBytes,
  lastRequestLog,
  LECTURE_DATE,
  setupUploadedLecture,
  storeSnapshot,
  type ReadFailure,
} from '../../helpers/lecturePageFixtures.js';
import { docsUnder } from '../../helpers/mediaFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

const AUDIO = `/api/lectures/${LECTURE_DATE}/audio`;

describe('S4-3 acceptance 5: drive outage on API-23 → 503 and no Firestore write', () => {
  it.each<ReadFailure>(['http_500', 'timeout', 'not_206', 'auth_401'])('drive %s → 503 DRIVE_UNAVAILABLE, writes 0, no audit or alert', async (failure) => {
    const drive = new FailingReadDrive();
    const { env, uid, fileId } = await setupUploadedLecture(envs, drive);
    const audits = docsUnder(env, 'media_audit').length;
    const alerts = docsUnder(env, 'ops_alerts').length;
    const before = storeSnapshot(env);
    const writes = env.store.writes.length;
    drive.failure = failure;
    drive.reads = 0; // 업로드 검증의 Range 16KB 확인은 빼고 센다.

    const { response, body } = await getBytes(env, uid, AUDIO, { Range: 'bytes=0-1023' });
    expect(response.status).toBe(503);
    const json = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    expect(json.error).toBe('DRIVE_UNAVAILABLE');
    expect(body.toString('utf8')).not.toContain(fileId);
    expect(drive.reads).toBe(1);

    expect(env.store.writes.length).toBe(writes);
    expect(storeSnapshot(env)).toBe(before);
    expect(docsUnder(env, 'media_audit')).toHaveLength(audits);
    expect(docsUnder(env, 'ops_alerts')).toHaveLength(alerts);
    expect(lastRequestLog(env)).toMatchObject({ method: 'GET', status: '503', fs_writes: 0 });
    // 구조화 에러 로그만 남긴다(값·주소 없이 코드만).
    const errorLogs = env.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry.stage === 'lecture_audio');
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]).toMatchObject({ status: 'error' });
    expect(env.logs.join('\n')).not.toContain(fileId);
  });

  it('recovers on the next request once the drive answers again (no state was written)', async () => {
    const drive = new FailingReadDrive();
    const { env, uid } = await setupUploadedLecture(envs, drive);
    drive.failure = 'http_500';
    expect((await getBytes(env, uid, AUDIO, { Range: 'bytes=0-9' })).response.status).toBe(503);
    drive.failure = 'ok';
    expect((await getBytes(env, uid, AUDIO, { Range: 'bytes=0-9' })).response.status).toBe(206);
  });

  it('GET /api/lectures/:date itself does not touch the drive', async () => {
    const drive = new FailingReadDrive();
    const { env, uid } = await setupUploadedLecture(envs, drive);
    drive.failure = 'http_500';
    drive.reads = 0;
    const { response } = await getBytes(env, uid, `/api/lectures/${LECTURE_DATE}`);
    expect(response.status).toBe(200);
    expect(drive.reads).toBe(0);
  });
});
