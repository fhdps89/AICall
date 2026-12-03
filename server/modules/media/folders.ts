import { Timestamp } from 'firebase-admin/firestore';
import { txSetValidated, type Db, type DocData } from '../../lib/firestore.js';
import { DriveStateSchema } from '../../lib/schema/index.js';
import type { DriveState } from '../../../shared/types/entities.js';
import {
  DRIVE_ROOT_NAME,
  DRIVE_STATE_PATH,
  LECTURES_DIR,
  RECORDINGS_DIR,
  assertSafeSegment,
  type MediaKind,
} from './paths.js';
import type { MediaDeps } from './types.js';

type UserFolders = DriveState['user_folders'][string];

// 같은 프로세스 안에서 같은 사용자 폴더를 동시에 만들지 않게 합친다(드라이브 어댑터 인스턴스별). 프로세스 사이의 경합은 아래 트랜잭션이 맡는다.
const inflight = new WeakMap<object, Map<string, Promise<UserFolders>>>();

/** 드라이브 상태 문서를 읽는다. 없으면 null. */
export async function readDriveState(db: Db): Promise<DriveState | null> {
  const raw: DocData | null = await db.get(DRIVE_STATE_PATH);
  if (raw === null) {
    return null;
  }
  const parsed = DriveStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function createFolders(deps: MediaDeps, uid: string, base: DriveState | null): Promise<{ root: string; lectures: string; recordings: string; user: UserFolders }> {
  const seededRoot = deps.driveRootFolderId?.trim();
  const root =
    base?.root_id ??
    (seededRoot && seededRoot.length > 0 ? seededRoot : await deps.drive.ensureFolder(DRIVE_ROOT_NAME, null));
  const lectures = base?.lectures_id ?? (await deps.drive.ensureFolder(LECTURES_DIR, root));
  const recordings = base?.recordings_id ?? (await deps.drive.ensureFolder(RECORDINGS_DIR, root));
  const user: UserFolders = {
    lectures_id: await deps.drive.ensureFolder(uid, lectures),
    recordings_id: await deps.drive.ensureFolder(uid, recordings),
  };
  return { root, lectures, recordings, user };
}

async function resolveUserFolders(deps: MediaDeps, uid: string): Promise<UserFolders> {
  const cached = (await readDriveState(deps.db))?.user_folders[uid];
  if (cached) {
    return cached;
  }
  const base = await readDriveState(deps.db);
  const created = await createFolders(deps, uid, base);
  // 캐시 경합: 읽은 뒤 다른 요청이 먼저 같은 사용자를 기록했을 수 있다. 트랜잭션 안에서 다시 읽고, 이미 있으면 먼저 기록한 값을 쓴다.
  return deps.db.runTransaction(async (tx) => {
    const raw = await tx.get(DRIVE_STATE_PATH);
    const parsed = raw === null ? null : DriveStateSchema.safeParse(raw);
    const current = parsed?.success ? parsed.data : null;
    const winner = current?.user_folders[uid];
    if (winner) {
      return winner;
    }
    const next: DriveState = {
      root_id: current?.root_id ?? created.root,
      lectures_id: current?.lectures_id ?? created.lectures,
      recordings_id: current?.recordings_id ?? created.recordings,
      user_folders: { ...(current?.user_folders ?? {}), [uid]: created.user },
      updated_at: Timestamp.fromDate(deps.clock.now()),
    };
    txSetValidated(tx, DriveStateSchema, DRIVE_STATE_PATH, next);
    return created.user;
  });
}

/**
 * 사용자 폴더 ID(원콜V2/lectures/{uid}, 원콜V2/recordings/{uid})를 돌려준다. `system_state/drive.user_folders`에 캐시하고,
 * 없으면 드라이브에서 찾거나 만든 뒤 기록한다. 같은 사용자를 동시에 만들려 하면 한 쪽 값으로 모인다.
 */
export async function ensureUserFolders(deps: MediaDeps, uid: string): Promise<UserFolders> {
  assertSafeSegment(uid, 'uid');
  let pending = inflight.get(deps.drive);
  if (!pending) {
    pending = new Map();
    inflight.set(deps.drive, pending);
  }
  const existing = pending.get(uid);
  if (existing) {
    return existing;
  }
  const promise = resolveUserFolders(deps, uid).finally(() => {
    pending?.delete(uid);
  });
  pending.set(uid, promise);
  return promise;
}

export async function ensureUserFolderId(deps: MediaDeps, uid: string, kind: MediaKind): Promise<string> {
  const folders = await ensureUserFolders(deps, uid);
  return kind === 'lecture' ? folders.lectures_id : folders.recordings_id;
}
