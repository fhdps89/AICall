import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONSENT_VERSION } from '../../../server/config/consent.js';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { DriveStoreError } from '../../../server/adapters/drive/types.js';
import { createTestEnv, TEST_ALLOWED_ORIGIN, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { signUpReal } from '../../helpers/flows.js';
import { FAKE_AUDIO, FAKE_CALL_ID, auditRows, opsAlertCodes, seedUploadedLecture, seedUploadedRecording } from '../../helpers/mediaFixtures.js';

const NOW = '2026-12-02T19:30:00.000Z'; // KST 2026-12-03 04:30
const EMAIL = 'kim.student@example.test';

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

function track(client: AuthedRequest): AuthedRequest {
  open.push(client);
  return client;
}

const errorOf = async (response: Response): Promise<string> => ((await response.json()) as { error: string }).error;

interface DriveStateDoc {
  user_folders: Record<string, { lectures_id: string; recordings_id: string }>;
}

function userFolders(env: TestEnv, uid: string): { lectures_id: string; recordings_id: string } {
  const folders = (env.store.peek('system_state/drive') as DriveStateDoc | null)?.user_folders[uid];
  if (!folders) throw new Error(`no folders for ${uid}`);
  return folders;
}

async function userFileCount(env: TestEnv, uid: string): Promise<number> {
  const folders = userFolders(env, uid);
  return (await env.drive.listChildren(folders.lectures_id)).length + (await env.drive.listChildren(folders.recordings_id)).length;
}

/** 이름 규칙 밖·메타 없는 파일(고아)을 사용자 강의 폴더에 직접 올린다. */
async function uploadOrphan(env: TestEnv, uid: string, name: string): Promise<string> {
  const { id } = await env.drive.uploadResumable('/tmp/orphan.mp3', {
    name,
    parentId: userFolders(env, uid).lectures_id,
    description: 'orphan',
    mime: 'audio/mpeg',
  });
  return id;
}

/** 실제 가입(초대 + API-02) 뒤 동의하고, 강의 2편 + 녹음 1개 + 고아 파일 1개를 드라이브에 둔다. */
async function seedRealUserWithMedia(env: TestEnv, uid = 'u1'): Promise<AuthedRequest> {
  const client = track(await signUpReal(env, uid, EMAIL));
  expect((await client.post('/api/account/consent', { consent_version: CONSENT_VERSION })).status).toBe(204);
  await seedUploadedLecture(env, uid, '2026-12-02', { seedAccount: false, kind: 'real' });
  await seedUploadedLecture(env, uid, '2026-12-03', { seedAccount: false, kind: 'real' });
  await seedUploadedRecording(env, uid, FAKE_CALL_ID, '2026-12-03', { seedAccount: false, kind: 'real' });
  await uploadOrphan(env, uid, '2026-11-20_v1.mp3');
  expect(await userFileCount(env, uid)).toBe(4);
  return client;
}

function makeEnv(drive: MockDriveStore = new MockDriveStore({ readFile: async () => FAKE_AUDIO })): TestEnv {
  return createTestEnv({ now: NOW, drive });
}

describe('acceptance 1: POST /api/account/delete removes the user drive files and closes the account', () => {
  it('202, drive files 0, account disabled with consent cleared, metadata emptied, every later API refused', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    // 다른 사용자의 파일은 건드리지 않는다.
    const other = await seedUploadedLecture(env, 'u2', '2026-12-03');

    const response = await client.post('/api/account/delete', { confirm: true });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 4, files_failed: 0 });

    // 파일 0(폴더 목록과 저장소 둘 다), 다른 사용자 파일은 그대로
    expect(await userFileCount(env, 'u1')).toBe(0);
    expect(env.drive.hasFile(other.fileId)).toBe(true);
    expect(env.drive.getStoredFileCount()).toBe(1);

    const account = env.store.peek('accounts/u1') as Record<string, unknown>;
    expect(account.status).toBe('disabled');
    expect(account.recording_consent_at).toBeNull();
    expect(account.recording_consent_version).toBeNull();

    // 메타는 비우고 텍스트(script_text)는 남긴다
    for (const date of ['2026-12-02', '2026-12-03']) {
      const lecture = env.store.peek(`accounts/u1/lectures/${date}`) as Record<string, unknown>;
      expect(lecture).toMatchObject({ drive_file_id: null, drive_path: null, playable: false, expires_at: null });
      expect(lecture.script_text).toBe('FAKE_SCRIPT_TEXT_KEPT_AFTER_EXPIRY');
    }
    expect(env.store.peek(`accounts/u1/calls/${FAKE_CALL_ID}/recording/main`)).toMatchObject({ drive_file_id: null, drive_path: null, expires_at: null });

    // 삭제 감사(E-15) 4건, 실패 0, 경보 0
    const deletes = auditRows(env).filter((row) => row.uid === 'u1' && row.action === 'delete');
    expect(deletes).toHaveLength(4);
    expect(deletes.every((row) => row.result === 'ok' && row.actor === 'system')).toBe(true);
    expect(opsAlertCodes(env)).toEqual([]);

    // 이후 API 거부
    for (const call of [client.get('/api/home'), client.post('/api/account/consent/withdraw', {}), client.post('/api/account/delete', { confirm: true })]) {
      const later = await call;
      expect(later.status).toBe(403);
      expect(await errorOf(later)).toBe('ACCOUNT_DISABLED');
    }
    // 새 로그인(세션 발급)도 거부
    const anonymous = track(await env.anonymousRequest());
    const signIn = await anonymous.post('/api/session', { idToken: env.auth.issueIdToken({ uid: 'u1', email: EMAIL }) }, { headers: { Origin: TEST_ALLOWED_ORIGIN } });
    expect(signIn.status).toBe(403);
    expect(await errorOf(signIn)).toBe('ACCOUNT_DISABLED');
  });

  it('writes = account 1 + per file (audit 1 + metadata 1 when it has metadata): 1 + 4 + 3 = 8', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    expect((await client.post('/api/account/delete', { confirm: true })).status).toBe(202);
    const entry = env.requestLogs().find((line) => line.path === '/api/account/delete') as { fs_writes: number; status: string };
    expect(entry.status).toBe('202');
    expect(entry.fs_writes).toBe(8);
  });

  it('a user with no drive folder yet is closed with 0 files and 1 write', async () => {
    const env = makeEnv();
    const client = track(await signUpReal(env, 'u1', EMAIL));
    const response = await client.post('/api/account/delete', { confirm: true });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 0, files_failed: 0 });
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('disabled');
    expect((env.requestLogs().at(-1) as { fs_writes: number }).fs_writes).toBe(1);
  });

  it('a file already in the trash or already gone counts as deleted', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    const lecture = env.store.peek('accounts/u1/lectures/2026-12-02') as { drive_file_id: string };
    env.drive.trashFile(lecture.drive_file_id);
    const response = await client.post('/api/account/delete', { confirm: true });
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 4, files_failed: 0 });
    expect(env.drive.getStoredFileCount()).toBe(0);
  });
});

describe('API-06 request checks', () => {
  for (const [label, body] of [
    ['missing body', undefined],
    ['confirm false', { confirm: false }],
    ['confirm as a string', { confirm: 'true' }],
    ['unknown key', { confirm: true, uid: 'u2' }],
  ] as const) {
    it(`400 VALIDATION_FAILED for ${label}, nothing deleted or written`, async () => {
      const env = makeEnv();
      const client = await seedRealUserWithMedia(env);
      const before = env.store.writes.length;
      const response = await client.post('/api/account/delete', body);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('VALIDATION_FAILED');
      expect(env.store.writes).toHaveLength(before);
      expect(await userFileCount(env, 'u1')).toBe(4);
      expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('active');
    });
  }

  it('without a session 401, without the CSRF header 403, and nothing is deleted', async () => {
    const env = makeEnv();
    await seedRealUserWithMedia(env);
    const noSession = track(await env.authedRequest('u1', { noSession: true }));
    expect((await noSession.post('/api/account/delete', { confirm: true })).status).toBe(401);
    const noCsrf = track(await env.authedRequest('u1', { email: EMAIL, csrf: 'missing' }));
    const forged = await noCsrf.post('/api/account/delete', { confirm: true });
    expect(forged.status).toBe(403);
    expect(await errorOf(forged)).toBe('CSRF_FAILED');
    expect(await userFileCount(env, 'u1')).toBe(4);
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('active');
  });

  it('404 NOT_FOUND for a signed-in user who never created an account', async () => {
    const env = makeEnv();
    const client = track(await env.authedRequest('ghost', { email: 'ghost@example.test' }));
    const response = await client.post('/api/account/delete', { confirm: true });
    expect(response.status).toBe(404);
    expect(env.store.peek('accounts/ghost')).toBeNull();
  });
});

/** 폴더 하나의 목록 읽기를 실패시키는 모의 드라이브. */
class ListFailingDrive extends MockDriveStore {
  failListFor: string | null = null;
  override async listChildren(folderId: string): Promise<Array<{ id: string; name: string; size: number; trashed: boolean }>> {
    if (folderId === this.failListFor) {
      throw new DriveStoreError('api_error', 500, 'Mock Drive 500 list');
    }
    return super.listChildren(folderId);
  }
}

describe('edge: drive failure during deletion', () => {
  it('a failed delete raises DRIVE_DELETE_FAILED at once and the account is still locked disabled', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    env.drive.failNextDeletes(1);

    const response = await client.post('/api/account/delete', { confirm: true });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 3, files_failed: 1 });
    expect(await userFileCount(env, 'u1')).toBe(1);

    expect(opsAlertCodes(env)).toEqual(['DRIVE_DELETE_FAILED']);
    const alert = env.store.peek('ops_alerts/2026-12-03_DRIVE_DELETE_FAILED') as { detail: string; account_kind: string };
    expect(alert.account_kind).toBe('real');
    expect(alert.detail).toMatch(/^account_delete uid=[0-9a-f]{8} failed=1 total=4 reason=delete_failed$/);
    expect(alert.detail).not.toContain('u1');
    expect(alert.detail).not.toContain('@');
    expect(auditRows(env).filter((row) => row.action === 'delete' && row.result === 'fail')).toHaveLength(1);

    const account = env.store.peek('accounts/u1') as Record<string, unknown>;
    expect(account.status).toBe('disabled');
    expect(account.recording_consent_at).toBeNull();
    const later = await client.get('/api/home');
    expect(later.status).toBe(403);
    expect(await errorOf(later)).toBe('ACCOUNT_DISABLED');
  });

  it('every delete failing still locks the account, and the alert is one document', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    env.drive.failNextDeletes(Number.POSITIVE_INFINITY);
    const response = await client.post('/api/account/delete', { confirm: true });
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 0, files_failed: 4 });
    expect(opsAlertCodes(env)).toEqual(['DRIVE_DELETE_FAILED']);
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('disabled');
  });

  it('when a folder cannot be listed, files known from metadata are still deleted and the alert says list_failed', async () => {
    const drive = new ListFailingDrive({ readFile: async () => FAKE_AUDIO });
    const env = makeEnv(drive);
    const client = await seedRealUserWithMedia(env);
    // 녹음 메타를 통화 목록으로 찾을 수 있게 통화 문서 자리를 둔다(실제로는 S2-2가 만든다).
    await env.store.set(`accounts/u1/calls/${FAKE_CALL_ID}`, { call_id: FAKE_CALL_ID });
    const folders = userFolders(env, 'u1');
    drive.failListFor = folders.lectures_id;

    const response = await client.post('/api/account/delete', { confirm: true });
    // 강의 2편(메타) + 녹음 1개(폴더·메타) = 3개 삭제, 메타 없는 고아 파일은 목록을 못 읽어 남는다, 폴더 실패 1건
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 3, files_failed: 1 });
    drive.failListFor = null;
    expect(await userFileCount(env, 'u1')).toBe(1);
    const alert = env.store.peek('ops_alerts/2026-12-03_DRIVE_DELETE_FAILED') as { detail: string };
    expect(alert.detail).toContain('reason=list_failed');
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('disabled');
  });

  it('when collecting targets itself fails, the account is still locked and DRIVE_DELETE_FAILED says collect_failed', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    vi.spyOn(env.store, 'list').mockRejectedValueOnce(new Error('firestore down'));
    const response = await client.post('/api/account/delete', { confirm: true });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 0, files_failed: 1 });
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('disabled');
    const alert = env.store.peek('ops_alerts/2026-12-03_DRIVE_DELETE_FAILED') as { detail: string };
    expect(alert.detail).toMatch(/failed=1 total=0 reason=collect_failed$/);
  });

  it('a lecture document whose id is not a date still has its file deleted (metadata left as is)', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    const stray = await uploadOrphan(env, 'u1', 'stray.mp3');
    await env.store.set('accounts/u1/lectures/not-a-date', { drive_file_id: stray, drive_path: null });
    const response = await client.post('/api/account/delete', { confirm: true });
    expect(await response.json()).toEqual({ status: 'disabled', files_deleted: 5, files_failed: 0 });
    expect(env.drive.hasFile(stray)).toBe(false);
    expect(env.store.peek('accounts/u1/lectures/not-a-date')).toMatchObject({ drive_file_id: stray });
  });
});

describe('edge: signing up again with the same email after deletion', () => {
  it('the same Google account (same uid) cannot reopen the closed account: session and sign-up are both 403', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    expect((await client.post('/api/account/delete', { confirm: true })).status).toBe(202);

    const again = await client.post('/api/account', { curriculum: 'opic' });
    expect(again.status).toBe(403);
    expect(await errorOf(again)).toBe('ACCOUNT_DISABLED');
    const anonymous = track(await env.anonymousRequest());
    const signIn = await anonymous.post('/api/session', { idToken: env.auth.issueIdToken({ uid: 'u1', email: EMAIL }) }, { headers: { Origin: TEST_ALLOWED_ORIGIN } });
    expect(signIn.status).toBe(403);
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('disabled');
  });

  it('a new Firebase uid with the same email (after the operator removes the auth user) signs up into a fresh empty account', async () => {
    const env = makeEnv();
    const client = await seedRealUserWithMedia(env);
    expect((await client.post('/api/account/delete', { confirm: true })).status).toBe(202);

    const fresh = track(await env.authedRequest('u1-new', { email: EMAIL }));
    const created = await fresh.post('/api/account', { curriculum: 'us_travel' });
    expect(created.status).toBe(201);
    const account = env.store.peek('accounts/u1-new') as Record<string, unknown>;
    expect(account).toMatchObject({ status: 'active', email: EMAIL, recording_consent_at: null });
    // 옛 계정의 기록은 새 계정으로 옮겨 오지 않는다(새 uid 아래는 비어 있다).
    expect(env.store.paths().filter((path) => path.startsWith('accounts/u1-new/lectures/') || path.startsWith('accounts/u1-new/calls/'))).toEqual([]);
    const home = await fresh.get('/api/home');
    expect(home.status).toBe(200);
    expect((env.store.peek('accounts/u1') as { status: string }).status).toBe('disabled');
  });
});
