import { afterEach, describe, expect, it } from 'vitest';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { ORPHAN_ALERT_CODE } from '../../../server/modules/media/audit.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import {
  FAKE_CALL_ID,
  auditRows,
  docsUnder,
  foreignWrites,
  makeDrive,
  opsAlertCodes,
  seedUploadedLecture,
  seedUploadedRecording,
} from '../../helpers/mediaFixtures.js';

const D_UPLOAD = '2026-12-02T19:30:00.000Z'; // D = 2026-12-03 04:30 KST
const D14_0359 = '2026-12-16T18:59:00.000Z'; // 2026-12-17 03:59 KST
const D14_0400 = '2026-12-16T19:00:00.000Z'; // 2026-12-17 04:00 KST

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function run(env: TestEnv, body: unknown = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  open.push(client);
  const response = await client.post('/internal/jobs/media/run', body, { headers: { 'X-Internal-Secret': env.internalSecret } });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

const lectureDoc = (env: TestEnv, uid: string, date: string): Record<string, unknown> =>
  env.store.peek(`accounts/${uid}/lectures/${date}`) as Record<string, unknown>;

class SlowDrive extends MockDriveStore {
  onDelete: () => void | Promise<void> = () => undefined;
  async deleteForever(fileId: string): Promise<void> {
    await this.onDelete();
    return super.deleteForever(fileId);
  }
}

describe('acceptance 1: expiry boundary D+14 04:00 KST with a fixed clock', () => {
  it('leaves the file at 03:59 and deletes it at 04:00, clearing drive_file_id and keeping script_text', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    expect(ok.expiresAt.toISOString()).toBe(D14_0400);

    env.clock.set(D14_0359);
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
    expect(env.drive.hasFile(ok.fileId)).toBe(true);
    expect(lectureDoc(env, 'u1', '2026-12-03').drive_file_id).toBe(ok.fileId);
    expect(lectureDoc(env, 'u1', '2026-12-03').playable).toBe(true);

    env.clock.set(D14_0400);
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 1 } });
    expect(env.drive.hasFile(ok.fileId)).toBe(false);
    const doc = lectureDoc(env, 'u1', '2026-12-03');
    expect(doc.drive_file_id).toBeNull();
    expect(doc.drive_path).toBeNull();
    expect(doc.playable).toBe(false);
    expect(doc.expires_at).toBeNull();
    expect(doc.script_text).toBe('FAKE_SCRIPT_TEXT_KEPT_AFTER_EXPIRY');
    expect(auditRows(env).filter((row) => row.action === 'expire')).toMatchObject([{ result: 'ok', drive_file_id: ok.fileId, uid: 'u1', kind: 'lecture' }]);
    expect(foreignWrites(env)).toEqual([]);

    // 이미 비워졌으니 다시 불러도 할 일 없음
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
  });

  it('zero targets: 200 {remaining:0, processed:0} and no audit rows', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
    expect(auditRows(env)).toEqual([]);
  });

  it('expires a recording found through the drive folder scan and clears its metadata', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const ok = await seedUploadedRecording(env, 'u1', FAKE_CALL_ID, '2026-12-03');
    env.clock.set(D14_0359);
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 0 });
    expect(env.drive.hasFile(ok.fileId)).toBe(true);
    env.clock.set(D14_0400);
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 1 });
    expect(env.drive.hasFile(ok.fileId)).toBe(false);
    const doc = env.store.peek(`accounts/u1/calls/${FAKE_CALL_ID}/recording/main`) as Record<string, unknown>;
    expect(doc.drive_file_id).toBeNull();
    expect(doc.expires_at).toBeNull();
    expect(doc.upload_status).toBe('verified');
    expect(auditRows(env).filter((row) => row.action === 'expire' && row.kind === 'recording')).toHaveLength(1);
  });


  it('expires a trashed recording found through the drive folder scan and clears its metadata', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const ok = await seedUploadedRecording(env, 'u1', FAKE_CALL_ID, '2026-12-03');
    expect(env.drive.trashFile(ok.fileId)).toBe(true);
    env.clock.set(D14_0400);
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 1 });
    expect(env.drive.hasFile(ok.fileId)).toBe(false);
    const doc = env.store.peek(`accounts/u1/calls/${FAKE_CALL_ID}/recording/main`) as Record<string, unknown>;
    expect(doc.drive_file_id).toBeNull();
  });

  it('a recording uploaded late (retry) keeps its upload-day expiry, not the call-date one', async () => {
    const env = createTestEnv({ now: '2026-12-04T19:30:00.000Z', drive: makeDrive() }); // 12-05 KST upload of a 12-03 call
    const ok = await seedUploadedRecording(env, 'u1', FAKE_CALL_ID, '2026-12-03');
    expect(ok.expiresAt.toISOString()).toBe('2026-12-18T19:00:00.000Z');
    env.clock.set(D14_0400); // call-date based bound reached, upload-day based expiry not yet
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 0 });
    expect(env.drive.hasFile(ok.fileId)).toBe(true);
  });

  it('does not clear metadata that already points to a newer file (regeneration)', async () => {
    const drive = new SlowDrive({ readFile: async () => (await import('../../helpers/mediaFixtures.js')).FAKE_AUDIO });
    const env = createTestEnv({ now: D_UPLOAD, drive });
    const old = await seedUploadedLecture(env, 'u1', '2026-12-03');
    // 옛 파일을 지우는 사이 재생성이 새 파일을 메타에 커밋한 경쟁 상황
    drive.onDelete = () => env.store.update('accounts/u1/lectures/2026-12-03', { drive_file_id: 'newer-file' });
    env.clock.set(new Date(D14_0400));
    const result = await run(env);
    expect(result.json).toEqual({ remaining: 0, processed: 1 });
    expect(env.drive.hasFile(old.fileId)).toBe(false);
    expect(lectureDoc(env, 'u1', '2026-12-03').drive_file_id).toBe('newer-file');
  });
});

describe('acceptance 5: time budget and {remaining, processed}', () => {
  it('stops at the budget and reports the rest as remaining; the next call finishes', async () => {
    const drive = new SlowDrive({ readFile: async () => (await import('../../helpers/mediaFixtures.js')).FAKE_AUDIO });
    const env = createTestEnv({ now: D_UPLOAD, drive, mediaRunBudgetMs: 240_000 });
    for (const date of ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']) {
      await seedUploadedLecture(env, 'u1', date, { seedAccount: date === '2026-12-03' });
    }
    env.clock.set(new Date(D14_0400));
    drive.onDelete = () => env.clock.advanceBy(100_000); // 삭제 한 건에 100초
    const first = await run(env);
    // 시작 0초, 100초, 200초에는 예산(240초) 안이라 3건, 300초에서 멈춤
    expect(first.json).toEqual({ remaining: 2, processed: 3 });
    expect(drive.getStoredFileCount()).toBe(2);
    const second = await run(env);
    expect(second.json).toEqual({ remaining: 0, processed: 2 });
    expect(drive.getStoredFileCount()).toBe(0);
  });

  it('answers within budget with plain numbers', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const { json } = await run(env);
    expect(Object.keys(json).sort()).toEqual(['processed', 'remaining']);
    expect(typeof json.processed).toBe('number');
    expect(typeof json.remaining).toBe('number');
  });
});

describe('delete failures retry on the next run', () => {
  it('keeps the metadata when the delete fails, retries, and raises DRIVE_DELETE_FAILED once after 3 failures', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    env.drive.failNextDeletes(3);
    env.clock.set(new Date(D14_0400));
    for (let i = 1; i <= 3; i += 1) {
      expect((await run(env)).json).toEqual({ remaining: 0, processed: 1 });
      expect(lectureDoc(env, 'u1', '2026-12-03').drive_file_id).toBe(ok.fileId);
      expect(opsAlertCodes(env).filter((code) => code === 'DRIVE_DELETE_FAILED')).toHaveLength(i === 3 ? 1 : 0);
      env.clock.advanceBy(10 * 60 * 1000);
    }
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 1 });
    expect(lectureDoc(env, 'u1', '2026-12-03').drive_file_id).toBeNull();
    expect(opsAlertCodes(env).filter((code) => code === 'DRIVE_DELETE_FAILED')).toHaveLength(1);
  });

  it('a file already gone or trashed still ends with the metadata cleared', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const gone = await seedUploadedLecture(env, 'u1', '2026-12-03');
    const trashed = await seedUploadedLecture(env, 'u1', '2026-12-04', { seedAccount: false });
    await env.drive.deleteForever(gone.fileId);
    env.drive.trashFile(trashed.fileId);
    env.clock.set(new Date(D14_0400));
    env.clock.advanceBy(24 * 60 * 60 * 1000);
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 2 });
    expect(lectureDoc(env, 'u1', '2026-12-03').drive_file_id).toBeNull();
    expect(lectureDoc(env, 'u1', '2026-12-04').drive_file_id).toBeNull();
    expect(env.drive.getStoredFileCount()).toBe(0);
  });
});

describe('quota inside media/run', () => {
  it('QUOTA_90 is one document per date even when media/run runs twice', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive({ quota: { usage: 91, limit: 100 } }) });
    await run(env);
    await run(env);
    expect(docsUnder(env, 'ops_alerts')).toHaveLength(1);
    expect(opsAlertCodes(env)).toEqual(['QUOTA_90']);
  });

  it('an unlimited account never alerts', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive({ quota: { usage: 10 ** 14, limit: null } }) });
    await run(env);
    expect(opsAlertCodes(env)).toEqual([]);
  });
});

describe('drive credentials rejected while running', () => {
  it('skips drive work, raises DRIVE_AUTH_FAILED, and recovers once the quota probe works again', async () => {
    const drive = makeDrive({ quotaError: 401 });
    const env = createTestEnv({ now: D_UPLOAD, drive });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    env.clock.set(new Date(D14_0400));
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 0 });
    expect(opsAlertCodes(env)).toEqual(['DRIVE_AUTH_FAILED']);
    expect(env.driveGuard.blocked).toBe(true);
    expect(drive.hasFile(ok.fileId)).toBe(true);
    expect(drive.calls.some((call) => call.method === 'deleteForever')).toBe(false);

    // 같은 환경에서 쿼터 오류를 없애면(모의 교체) 차단이 풀리고 만료가 처리된다
    drive.quotaStatusOk();
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 1 });
    expect(env.driveGuard.blocked).toBe(false);
  });
});

describe('orphan files: log + audit only (ORPHAN_ALERT_CODE = null)', () => {
  it('records an orphan once during the 04:00 window, never alerts, never deletes', async () => {
    expect(ORPHAN_ALERT_CODE).toBeNull();
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    // 메타를 잃은 파일(메타의 drive_file_id가 비어 있음)
    await env.store.update('accounts/u1/lectures/2026-12-03', { drive_file_id: null, expires_at: null, playable: false });
    env.clock.set(new Date('2026-12-04T19:10:00.000Z')); // 2026-12-05 04:10 KST
    await run(env);
    await run(env);
    const orphanRows = auditRows(env).filter((row) => typeof row.error === 'string' && row.error.startsWith('orphan_'));
    expect(orphanRows).toHaveLength(1);
    expect(orphanRows[0]).toMatchObject({ drive_file_id: ok.fileId, result: 'fail', action: 'verify', error: 'orphan_no_meta' });
    expect(opsAlertCodes(env)).toEqual([]);
    expect(env.drive.hasFile(ok.fileId)).toBe(true);
    expect(env.logs.some((line) => line.includes('media_orphan'))).toBe(true);
  });

  it('does not scan outside the 04:00 hour and ignores today\'s files (upload may still be committing)', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    await env.store.update('accounts/u1/lectures/2026-12-03', { drive_file_id: null, expires_at: null, playable: false });
    await run(env); // 같은 날 04:30 KST: 오늘 날짜 파일
    env.clock.set(new Date('2026-12-04T21:00:00.000Z')); // 2026-12-05 06:00 KST: 창 밖
    await run(env);
    expect(auditRows(env).filter((row) => String(row.error).startsWith('orphan_'))).toEqual([]);
    expect(env.drive.hasFile(ok.fileId)).toBe(true);
  });
});

describe('API-43 route wiring', () => {
  it('404 without the secret (even before a malformed body is parsed), 400 for a non-empty body, GET is 404', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive() });
    const client = await env.anonymousRequest();
    open.push(client);
    const bad = await fetch(`${client.baseUrl}/internal/jobs/media/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"x": ' });
    expect(bad.status).toBe(404);
    const wrong = await client.post('/internal/jobs/media/run', {}, { headers: { 'X-Internal-Secret': 'wrong' } });
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual(await bad.json());
    expect((await run(env, { force: true })).status).toBe(400);
    const get = await client.get('/internal/jobs/media/run', { headers: { 'X-Internal-Secret': env.internalSecret } });
    expect(get.status).toBe(404);
    expect(env.drive.calls).toEqual([]);
  });

  it('keeps tokens, secrets and emails out of the logs', async () => {
    const env = createTestEnv({ now: D_UPLOAD, drive: makeDrive({ quota: { usage: 95, limit: 100 } }) });
    await seedUploadedLecture(env, 'u1', '2026-12-03');
    env.clock.set(new Date(D14_0400));
    await run(env);
    const text = env.logs.join('\n');
    expect(text).not.toContain(env.internalSecret);
    expect(text).not.toMatch(/@/);
  });
});
