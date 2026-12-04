import { afterEach, describe, expect, it } from 'vitest';
import { DriveStoreError } from '../../../server/adapters/drive/types.js';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import { PREFLIGHT_ATTEMPTS } from '../../../server/modules/media/preflight.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { FAKE_AUDIO, auditRows, foreignWrites, makeDrive, opsAlertCodes, seedUploadedLecture } from '../../helpers/mediaFixtures.js';

const DATE = '2026-12-04';
const AT_0430 = kstAt(DATE, '04:30');
const AT_0630 = kstAt(DATE, '06:30');

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function preflight(env: TestEnv, body: unknown = {}, secret: string | null = env.internalSecret): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  open.push(client);
  const headers: Record<string, string> = secret === null ? {} : { 'X-Internal-Secret': secret };
  const response = await client.post('/internal/jobs/lectures/preflight', body, { headers });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

const lectureDoc = (env: TestEnv, uid: string): Record<string, unknown> => env.store.peek(`accounts/${uid}/lectures/${DATE}`) as Record<string, unknown>;
const preflightAudits = (env: TestEnv): Array<Record<string, unknown>> => auditRows(env).filter((row) => row.action === 'preflight');
const getMetaCalls = (drive: MockDriveStore, fileId: string): number =>
  drive.calls.filter((call) => call.method === 'getMeta' && call.args[0] === fileId).length;

/** 정해진 파일의 Range를 처음 n번 실패시키는 드라이브. */
class FlakyRangeDrive extends MockDriveStore {
  failRange = new Map<string, number>();
  onGetMeta: () => void = () => undefined;
  authFail = false;
  async getMeta(fileId: string): ReturnType<MockDriveStore['getMeta']> {
    this.onGetMeta();
    if (this.authFail) throw new DriveStoreError('auth_failed', 401, 'mock 401');
    return super.getMeta(fileId);
  }
  async readRange(fileId: string, range: { start: number; end: number }): ReturnType<MockDriveStore['readRange']> {
    const left = this.failRange.get(fileId) ?? 0;
    if (left > 0) {
      this.failRange.set(fileId, left - 1);
      throw new DriveStoreError('api_error', 500, 'mock 500');
    }
    return super.readRange(fileId, range);
  }
}

/** makeDrive와 같은 바이트(FAKE_AUDIO)를 쓰는 FlakyRangeDrive. */
const flakyDrive = (): FlakyRangeDrive => new FlakyRangeDrive({ readFile: async () => FAKE_AUDIO });

describe('S4-2 API-41 preflight: healthy files', () => {
  it('rechecks every playable lecture of the day, writes one preflight audit each, keeps playable, and does not recheck on the next call', async () => {
    const env = createTestEnv({ now: AT_0430, drive: makeDrive() });
    const a = await seedUploadedLecture(env, 'u1', DATE, { kind: 'real' });
    const b = await seedUploadedLecture(env, 'u2', DATE, { kind: 'test' });
    env.clock.set(AT_0630);

    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 2, failed: 0 } });
    expect(preflightAudits(env)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uid: 'u1', result: 'ok', drive_file_id: a.fileId, kind: 'lecture', error: null }),
        expect.objectContaining({ uid: 'u2', result: 'ok', drive_file_id: b.fileId, kind: 'lecture', error: null }),
      ]),
    );
    expect(preflightAudits(env)).toHaveLength(2);
    expect(lectureDoc(env, 'u1').playable).toBe(true);
    expect(lectureDoc(env, 'u2').playable).toBe(true);
    // Range 16KB 확인을 했다.
    expect(env.drive.calls.filter((call) => call.method === 'readRange' && call.args[0] === a.fileId).at(-1)?.args[1]).toEqual({ start: 0, end: 16_383 });

    // 같은 날 다시 부르면 이미 확인한 파일은 대상이 아니다(재호출이 처음부터 다시 돌지 않는다).
    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0, failed: 0 } });
    expect(preflightAudits(env)).toHaveLength(2);
    expect(foreignWrites(env)).toEqual([]);
    expect(opsAlertCodes(env)).toEqual([]);
  });

  it('a transient Range failure is retried in the same call and ends ok with a single audit', async () => {
    const drive = flakyDrive();
    const env = createTestEnv({ now: AT_0430, drive });
    const a = await seedUploadedLecture(env, 'u1', DATE, { kind: 'real' });
    env.clock.set(AT_0630);
    drive.failRange.set(a.fileId, 1);
    const before = getMetaCalls(drive, a.fileId);

    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 1, failed: 0 } });
    expect(getMetaCalls(drive, a.fileId) - before).toBe(2);
    expect(preflightAudits(env)).toEqual([expect.objectContaining({ result: 'ok', drive_file_id: a.fileId })]);
    expect(lectureDoc(env, 'u1').playable).toBe(true);
  });
});

describe('S4-2 acceptance 5: preflight failure → retry, MediaAudit(preflight), playable=false', () => {
  it('a trashed file is retried up to the attempt cap, then audited as failed, made unplayable and alerted once', async () => {
    const env = createTestEnv({ now: AT_0430, drive: makeDrive() });
    const bad = await seedUploadedLecture(env, 'u1', DATE, { kind: 'real' });
    const good = await seedUploadedLecture(env, 'u2', DATE, { kind: 'real' });
    env.clock.set(AT_0630);
    env.drive.trashFile(bad.fileId);
    const before = getMetaCalls(env.drive, bad.fileId);

    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 2, failed: 1 } });
    expect(getMetaCalls(env.drive, bad.fileId) - before).toBe(PREFLIGHT_ATTEMPTS);
    expect(preflightAudits(env).filter((row) => row.drive_file_id === bad.fileId)).toEqual([
      expect.objectContaining({ uid: 'u1', result: 'fail', error: 'trashed', action: 'preflight', actor: 'system' }),
    ]);
    expect(lectureDoc(env, 'u1').playable).toBe(false);
    // 메타는 남긴다(파일을 지우지 않는다). 만료·재생성이 정리한다.
    expect(lectureDoc(env, 'u1').drive_file_id).toBe(bad.fileId);
    expect(env.drive.hasFile(bad.fileId)).toBe(true);
    expect(lectureDoc(env, 'u2').playable).toBe(true);
    expect(good.fileId).not.toBe(bad.fileId);
    expect(opsAlertCodes(env)).toEqual(['DRIVE_VERIFY_FAILED']);
    expect(foreignWrites(env)).toEqual([]);

    // 다시 불러도 같은 실패를 두 번 기록하지 않는다(재생 불가 문서는 대상이 아니다).
    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0, failed: 0 } });
    expect(preflightAudits(env)).toHaveLength(2);
  });

  it('size or hash mismatch against the lecture metadata fails the same way', async () => {
    const env = createTestEnv({ now: AT_0430, drive: makeDrive() });
    await seedUploadedLecture(env, 'u1', DATE, { kind: 'test' });
    env.clock.set(AT_0630);
    // 메타가 드라이브와 어긋난 상황(파일 크기가 1바이트 다르다고 답한다).
    (env.drive as unknown as { scenario: string }).scenario = 'size_mismatch';
    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 1, failed: 1 } });
    expect(preflightAudits(env)).toEqual([expect.objectContaining({ result: 'fail', error: 'size_mismatch' })]);
    expect(lectureDoc(env, 'u1').playable).toBe(false);
    expect(env.store.peek(`ops_alerts/${DATE}_TEST_DRIVE_VERIFY_FAILED`)).toMatchObject({ account_kind: 'test' });
  });

  it('a rejected drive credential is not a file failure: no audit, playable unchanged, DRIVE_AUTH_FAILED, next tick retries', async () => {
    const drive = flakyDrive();
    const env = createTestEnv({ now: AT_0430, drive });
    await seedUploadedLecture(env, 'u1', DATE, { kind: 'real' });
    env.clock.set(AT_0630);
    drive.authFail = true;
    expect(await preflight(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0, failed: 0 } });
    expect(preflightAudits(env)).toEqual([]);
    expect(lectureDoc(env, 'u1').playable).toBe(true);
    expect(opsAlertCodes(env)).toContain('DRIVE_AUTH_FAILED');
  });
});

describe('S4-2 API-41 preflight: budget, body and secret', () => {
  it('stops at the 240 s budget with remaining > 0 and the next call finishes only the rest', async () => {
    const drive = flakyDrive();
    const env = createTestEnv({ now: AT_0430, drive });
    for (const uid of ['u1', 'u2', 'u3']) await seedUploadedLecture(env, uid, DATE, { kind: 'real' });
    env.clock.set(AT_0630);
    drive.onGetMeta = () => env.clock.advanceBy(130_000);

    const first = await preflight(env);
    expect(first).toEqual({ status: 200, json: { remaining: 1, processed: 2, failed: 0 } });
    const second = await preflight(env);
    expect(second).toEqual({ status: 200, json: { remaining: 0, processed: 1, failed: 0 } });
    expect(preflightAudits(env)).toHaveLength(3);
  });

  it('accepts {date} and rejects unknown fields or a bad date with 400; without the secret it is 404', async () => {
    const env = createTestEnv({ now: AT_0430, drive: makeDrive() });
    await seedUploadedLecture(env, 'u1', DATE, { kind: 'real' });
    env.clock.set(AT_0630);
    expect(await preflight(env, { date: '2026-12-05' })).toEqual({ status: 200, json: { remaining: 0, processed: 0, failed: 0 } });
    expect((await preflight(env, { date: '2026-13-01' })).status).toBe(400);
    expect((await preflight(env, { extra: 1 })).status).toBe(400);
    expect((await preflight(env, {}, null)).status).toBe(404);
    expect((await preflight(env, {}, 'wrong')).status).toBe(404);
    expect(preflightAudits(env)).toEqual([]);
    expect(await preflight(env, { date: DATE })).toEqual({ status: 200, json: { remaining: 0, processed: 1, failed: 0 } });
  });
});
