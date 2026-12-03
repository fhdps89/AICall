import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { createTestEnv } from '../../../helpers/createTestEnv.js';
import { makeDrive } from '../../../helpers/mediaFixtures.js';
import { ensureUserFolderId, ensureUserFolders, readDriveState } from '../../../../server/modules/media/folders.js';

describe('ensureUserFolders', () => {
  it('creates 원콜V2/lectures/{uid} and recordings/{uid} once and caches them in system_state/drive', async () => {
    const env = createTestEnv();
    const deps = env.mediaDeps();
    const first = await ensureUserFolders(deps, 'u1');
    const names = env.drive.getStoredFolders().map((folder) => folder.name);
    expect(names.sort()).toEqual(['lectures', 'recordings', 'u1', 'u1', '원콜V2'].sort());
    expect(names.some((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))).toBe(false); // 날짜 폴더 없음
    const state = await readDriveState(env.store);
    expect(state?.user_folders.u1).toEqual(first);

    const ensureCalls = env.drive.calls.filter((call) => call.method === 'ensureFolder').length;
    const second = await ensureUserFolders(deps, 'u1');
    expect(second).toEqual(first);
    expect(env.drive.calls.filter((call) => call.method === 'ensureFolder')).toHaveLength(ensureCalls); // 캐시 적중: 드라이브 호출 0

    await ensureUserFolders(deps, 'u2');
    const after = await readDriveState(env.store);
    expect(Object.keys(after?.user_folders ?? {}).sort()).toEqual(['u1', 'u2']);
    expect(env.drive.getStoredFolders().filter((folder) => folder.name === '원콜V2')).toHaveLength(1);
    expect(await ensureUserFolderId(deps, 'u1', 'lecture')).toBe(first.lectures_id);
    expect(await ensureUserFolderId(deps, 'u1', 'recording')).toBe(first.recordings_id);
  });

  it('rejects an unsafe uid before touching the drive', async () => {
    const env = createTestEnv();
    await expect(ensureUserFolders(env.mediaDeps(), 'a/b')).rejects.toThrow(RangeError);
    expect(env.drive.calls).toEqual([]);
  });

  it('concurrent calls for the same user in one process share one creation', async () => {
    const env = createTestEnv();
    const deps = env.mediaDeps();
    const [a, b] = await Promise.all([ensureUserFolders(deps, 'u1'), ensureUserFolders(deps, 'u1')]);
    expect(a).toEqual(b);
    expect(env.drive.getStoredFolders().filter((folder) => folder.parentId !== null && folder.name === 'u1')).toHaveLength(2);
  });

  it('cache race between two workers: the first recorded entry wins and both get it', async () => {
    const env = createTestEnv();
    // 서로 다른 드라이브 어댑터(= 서로 다른 프로세스)가 같은 사용자 폴더를 각자 만든 상황
    const driveA = makeDrive();
    const driveB = makeDrive();
    await driveB.ensureFolder('offset', null); // B가 만드는 폴더 ID가 A와 겹치지 않게 한다
    const base = env.mediaDeps();
    const [a, b] = await Promise.all([
      ensureUserFolders({ ...base, drive: driveA }, 'u1'),
      ensureUserFolders({ ...base, drive: driveB }, 'u1'),
    ]);
    expect(a).toEqual(b);
    const idsA = (await ensureUserFolders({ ...base, drive: makeDrive() }, 'u1')); // 캐시에서 읽으므로 새 어댑터도 같은 값
    expect(idsA).toEqual(a);
    const state = await readDriveState(env.store);
    expect(state?.user_folders.u1).toEqual(a);
    expect(Object.keys(state?.user_folders ?? {})).toEqual(['u1']);
  });

  it('uses ONCALL_V2_DRIVE_FOLDER_ID as the root only when system_state/drive has no root', async () => {
    const env = createTestEnv();
    const seeded = 'FAKE_CONFIGURED_ROOT_FOLDER_ID';
    const deps = { ...env.mediaDeps(), driveRootFolderId: seeded };
    await ensureUserFolders(deps, 'u1');
    const state = await readDriveState(env.store);
    expect(state?.root_id).toBe(seeded);
    const rootCreates = env.drive.calls.filter((call) => call.method === 'ensureFolder' && call.args[0] === '원콜V2');
    expect(rootCreates).toHaveLength(0);
    const childParents = env.drive.calls
      .filter((call) => call.method === 'ensureFolder' && (call.args[0] === 'lectures' || call.args[0] === 'recordings'))
      .map((call) => call.args[1]);
    expect(childParents).toEqual([seeded, seeded]);
  });

  it('keeps the stored root when system_state/drive already has one, even if a configured root id is present', async () => {
    const env = createTestEnv();
    await env.store.set('system_state/drive', {
      root_id: 'STORED_ROOT',
      lectures_id: 'STORED_LECTURES',
      recordings_id: 'STORED_RECORDINGS',
      user_folders: {},
      updated_at: Timestamp.fromDate(new Date('2026-12-03T00:00:00.000Z')),
    });
    const deps = { ...env.mediaDeps(), driveRootFolderId: 'CONFIGURED_ROOT' };
    await ensureUserFolders(deps, 'u1');
    const state = await readDriveState(env.store);
    expect(state?.root_id).toBe('STORED_ROOT');
    const rootCreates = env.drive.calls.filter((call) => call.method === 'ensureFolder' && call.args[0] === '원콜V2');
    expect(rootCreates).toHaveLength(0);
    const userParents = env.drive.calls
      .filter((call) => call.method === 'ensureFolder' && call.args[0] === 'u1')
      .map((call) => call.args[1]);
    expect(userParents).toEqual(['STORED_LECTURES', 'STORED_RECORDINGS']);
  });
});