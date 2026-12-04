import { Timestamp } from 'firebase-admin/firestore';
import { assertOwnedKeys, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { CallRecordingSchema, DailyLectureSchema } from '../../lib/schema/index.js';
import { kstDate } from '../../lib/kstDate.js';
import { log } from '../../logger.js';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { CallRecording, DailyLecture } from '../../../shared/types/entities.js';
import { hasOrphanAudit, recordOrphan } from './audit.js';
import { errorCode, isAuthFailure } from './errors.js';
import { readDriveState } from './folders.js';
import {
  ACCOUNTS_COLLECTION,
  DRIVE_ROOT_NAME,
  LECTURES_DIR,
  RECORDINGS_DIR,
  expiryLowerBound,
  lectureDocPath,
  lecturesCollectionPath,
  parseMediaFileName,
  recordingDocPath,
  type MediaKind,
} from './paths.js';
import { deleteDriveFile, type DeleteOutcome, type DeleteTarget } from './remove.js';
import type { MediaDeps } from './types.js';

export interface AccountRef {
  uid: string;
  accountKind: AccountKind;
}

export interface ExpiryTarget extends DeleteTarget {
  /** 메타데이터 문서 경로(강의 `accounts/{uid}/lectures/{date}`, 녹음 `accounts/{uid}/calls/{call_id}/recording/main`). */
  docPath: string;
}

export interface OrphanFile {
  uid: string;
  accountKind: AccountKind;
  kind: MediaKind;
  path: string;
  fileId: string;
  bytes: number;
}

/** 모든 계정(비활성 포함)의 uid와 종류. 계정은 11개 안팎이라 전체를 읽는다(컬렉션 그룹 질의 금지). */
export async function listAccounts(db: Db): Promise<AccountRef[]> {
  const rows = await db.list(ACCOUNTS_COLLECTION);
  return rows.map((row) => ({ uid: row.id, accountKind: row.data.kind === 'test' ? 'test' : 'real' }));
}

/**
 * 만료된 강의 파일: `expires_at <= now`이고 `drive_file_id`가 남은 강의. 계정마다 범위 질의 1번이고, 만료 처리 뒤에는 `expires_at`을 비워 다시 잡히지 않는다.
 * D일에 만든 파일의 `expires_at`은 D+14일 04:00이므로 그 시각 정각부터 대상이다(03:59는 아니다).
 */
export async function collectLectureTargets(db: Db, now: Date, accounts: readonly AccountRef[]): Promise<ExpiryTarget[]> {
  const targets: ExpiryTarget[] = [];
  const cutoff = Timestamp.fromDate(now);
  for (const account of accounts) {
    const rows = await db.list(lecturesCollectionPath(account.uid), { field: 'expires_at', op: '<=', value: cutoff });
    for (const row of rows) {
      const fileId = row.data.drive_file_id;
      if (typeof fileId !== 'string' || fileId.length === 0) {
        continue;
      }
      const path =
        typeof row.data.drive_path === 'string' && row.data.drive_path.length > 0
          ? row.data.drive_path
          : `${DRIVE_ROOT_NAME}/${LECTURES_DIR}/${account.uid}/${row.id}`;
      targets.push({
        uid: account.uid,
        accountKind: account.accountKind,
        kind: 'lecture',
        path,
        fileId,
        docPath: lectureDocPath(account.uid, row.id),
      });
    }
  }
  return targets;
}

export interface FolderScan {
  recordingTargets: ExpiryTarget[];
  orphans: OrphanFile[];
}

/**
 * 사용자 폴더(`system_state/drive.user_folders`)를 드라이브 쪽에서 훑는다. 녹음은 통화 문서를 전부 읽지 않고도(컬렉션 그룹 질의 금지)
 * 만료 대상을 찾도록 파일 이름의 날짜로 후보를 거른 뒤 그 후보만 메타 문서(`expires_at`)와 대조한다.
 * `orphans`가 true면 어제까지 날짜의 파일 중 메타의 `drive_file_id`와 맞지 않는 것을 고아 파일로 모은다(오늘 날짜 파일은 업로드 직후
 * 메타 커밋 전일 수 있어 보지 않는다). 폴더 하나를 읽지 못해도 나머지는 계속하고, 인증 거부면 차단을 켜고 거기서 멈춘다.
 */
export async function scanUserFolders(
  deps: MediaDeps,
  now: Date,
  accounts: readonly AccountRef[],
  options: { orphans: boolean },
): Promise<FolderScan> {
  const scan: FolderScan = { recordingTargets: [], orphans: [] };
  const state = await readDriveState(deps.db);
  if (state === null) {
    return scan;
  }
  const today: KstDate = kstDate(now);
  const kindOf = new Map(accounts.map((account) => [account.uid, account.accountKind]));
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };

  for (const uid of Object.keys(state.user_folders).sort()) {
    const folders = state.user_folders[uid];
    if (!folders) {
      continue;
    }
    const accountKind = kindOf.get(uid) ?? 'real';
    const kinds: Array<[MediaKind, string]> = [['recording', folders.recordings_id]];
    if (options.orphans) {
      kinds.push(['lecture', folders.lectures_id]);
    }
    for (const [kind, folderId] of kinds) {
      let children: Array<{ id: string; name: string; size: number; trashed: boolean }>;
      try {
        children = await deps.drive.listChildren(folderId);
      } catch (error) {
        log({ stage: 'media_scan', status: 'error', extra: { kind, error: errorCode(error) } }, logOptions);
        if (isAuthFailure(error)) {
          deps.guard.markFailed();
          return scan;
        }
        continue;
      }
      for (const file of children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const parsed = parseMediaFileName(kind, file.name);
        if (parsed === null) {
          continue;
        }
        const expiredCandidate = kind === 'recording' && expiryLowerBound(parsed.date).getTime() <= now.getTime();
        const pastDay = options.orphans && parsed.date < today;
        if (!expiredCandidate && !pastDay) {
          continue;
        }
        const docPath = kind === 'recording' ? recordingDocPath(uid, parsed.ref) : lectureDocPath(uid, parsed.date);
        const meta = await deps.db.get(docPath);
        const matches = meta !== null && meta.drive_file_id === file.id;
        const path = `${DRIVE_ROOT_NAME}/${kind === 'recording' ? RECORDINGS_DIR : LECTURES_DIR}/${uid}/${file.name}`;
        if (!matches) {
          if (pastDay) {
            scan.orphans.push({ uid, accountKind, kind, path, fileId: file.id, bytes: file.size });
          }
          continue;
        }
        const expiresAt = meta.expires_at;
        if (kind === 'recording' && expiresAt instanceof Timestamp && expiresAt.toMillis() <= now.getTime()) {
          scan.recordingTargets.push({ uid, accountKind, kind, path, fileId: file.id, docPath });
        }
      }
    }
  }
  return scan;
}

/** 아직 기록하지 않은 고아 파일만 로그 + MediaAudit 한 건으로 남긴다(경보 문서 없음, 파일은 지우지 않는다). 새로 기록한 수를 돌려준다. */
export async function reportOrphans(deps: MediaDeps, orphans: readonly OrphanFile[]): Promise<number> {
  let reported = 0;
  for (const orphan of orphans) {
    if (await hasOrphanAudit(deps.db, orphan.fileId)) {
      continue;
    }
    await recordOrphan(
      deps.db,
      deps.clock,
      { uid: orphan.uid, kind: orphan.kind, path: orphan.path, driveFileId: orphan.fileId, reason: 'orphan_no_meta', bytes: orphan.bytes },
      deps.sink ? { sink: deps.sink } : {},
    );
    reported += 1;
  }
  return reported;
}

type LectureClearKeys = 'drive_file_id' | 'drive_path' | 'playable' | 'expires_at';
type RecordingClearKeys = 'drive_file_id' | 'drive_path' | 'expires_at';

/**
 * 만료 삭제 뒤 메타데이터를 비운다. 그 사이 다른 파일로 바뀌었으면(재생성) 건드리지 않는다. 강의 `script_text`는 그대로 둔다.
 * 계정 삭제(API-06, `deleteAll.ts`)도 같은 정리를 쓴다.
 */
export async function clearExpiredMeta(deps: MediaDeps, target: ExpiryTarget): Promise<void> {
  await deps.db.runTransaction(async (tx) => {
    const current = await tx.get(target.docPath);
    if (current === null || current.drive_file_id !== target.fileId) {
      return;
    }
    if (target.kind === 'lecture') {
      const patch: OwnedPatch<DailyLecture, LectureClearKeys> = { drive_file_id: null, drive_path: null, playable: false, expires_at: null };
      assertOwnedKeys(patch, ['drive_file_id', 'drive_path', 'playable', 'expires_at']);
      txUpdateValidated(tx, DailyLectureSchema, target.docPath, patch);
    } else {
      const patch: OwnedPatch<CallRecording, RecordingClearKeys> = { drive_file_id: null, drive_path: null, expires_at: null };
      assertOwnedKeys(patch, ['drive_file_id', 'drive_path', 'expires_at']);
      txUpdateValidated(tx, CallRecordingSchema, target.docPath, patch);
    }
  });
}

/**
 * 만료 파일 하나를 지운다: 드라이브 영구 삭제 → `drive_file_id` 비우기 → MediaAudit `expire` 1건.
 * 삭제가 실패하면 메타를 그대로 두므로 다음 `media/run`이 같은 대상을 다시 잡는다(3회 실패 시 `DRIVE_DELETE_FAILED`).
 * 드라이브 삭제 뒤 메타 정리가 실패해도 다음 실행에서 404(이미 없음)로 이어서 끝난다.
 */
export async function expireTarget(deps: MediaDeps, target: ExpiryTarget): Promise<DeleteOutcome> {
  return deleteDriveFile(deps, target, { successAction: 'expire', afterDelete: () => clearExpiredMeta(deps, target) });
}
