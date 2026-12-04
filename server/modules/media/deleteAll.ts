import { createHash } from 'node:crypto';
import { log } from '../../logger.js';
import { errorCode, isAuthFailure, isNotFound } from './errors.js';
import { clearExpiredMeta, type AccountRef, type ExpiryTarget } from './expire.js';
import { readDriveState } from './folders.js';
import {
  ACCOUNTS_COLLECTION,
  DRIVE_ROOT_NAME,
  LECTURES_DIR,
  RECORDINGS_DIR,
  assertSafeSegment,
  lectureDocPath,
  lecturesCollectionPath,
  parseMediaFileName,
  recordingDocPath,
  type MediaKind,
} from './paths.js';
import { deleteDriveFile } from './remove.js';
import type { MediaDeps } from './types.js';

/** 계정 삭제 대상 하나. 메타 문서가 없는(이름 규칙 밖·고아) 파일은 `docPath`가 null이고 파일만 지운다. */
export interface AccountMediaTarget extends Omit<ExpiryTarget, 'docPath'> {
  docPath: string | null;
}

export interface DeleteAllResult {
  /** 찾은 파일 수(드라이브 폴더 목록 + 메타 문서의 `drive_file_id`, 같은 파일은 한 번). */
  total: number;
  deleted: number;
  /** 이미 없던 파일(404). 지운 것으로 본다. */
  alreadyGone: number;
  /** 지우지 못한 파일 수(+ 읽지 못한 폴더 수, 대상 수집 자체가 실패하면 +1). 0보다 크면 `DRIVE_DELETE_FAILED`를 올린다. */
  failed: number;
  /** 사용자 폴더 목록을 읽지 못했거나(이때는 메타 문서에 남은 파일만 지웠다) 대상 수집 자체가 실패했다. */
  listingFailed: boolean;
  /** 이번 호출이 `DRIVE_DELETE_FAILED` 경보 문서를 새로 만들었는가(같은 날짜·코드가 이미 있으면 false). */
  alerted: boolean;
}

function uidHash8(uid: string): string {
  return createHash('sha256').update(uid).digest('hex').slice(0, 8);
}

function folderPath(kind: MediaKind, uid: string, name: string): string {
  return `${DRIVE_ROOT_NAME}/${kind === 'recording' ? RECORDINGS_DIR : LECTURES_DIR}/${uid}/${name}`;
}

function docPathForFile(kind: MediaKind, uid: string, name: string): string | null {
  const parsed = parseMediaFileName(kind, name);
  if (parsed === null) {
    return null;
  }
  return kind === 'recording' ? recordingDocPath(uid, parsed.ref) : lectureDocPath(uid, parsed.date);
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * 그 사용자 드라이브 파일 목록을 모은다(읽기만).
 *  ① `system_state/drive.user_folders[uid]`의 강의·녹음 폴더를 드라이브에서 훑는다(휴지통 파일·이름 규칙 밖 파일 포함).
 *  ② 강의 문서(`accounts/{uid}/lectures`)와 녹음 메타(`accounts/{uid}/calls/{id}/recording/main`)에 남은 `drive_file_id`를 더한다
 *     (폴더 목록을 읽지 못했거나 다른 폴더에 있는 파일도 놓치지 않게). 컬렉션 그룹 질의는 쓰지 않는다.
 */
async function collectTargets(deps: MediaDeps, account: AccountRef): Promise<{ targets: AccountMediaTarget[]; listingFailures: number }> {
  const { uid, accountKind } = account;
  const byId = new Map<string, AccountMediaTarget>();
  const add = (target: AccountMediaTarget): void => {
    const existing = byId.get(target.fileId);
    if (!existing || (existing.docPath === null && target.docPath !== null)) {
      byId.set(target.fileId, target);
    }
  };
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  let listingFailures = 0;

  const folders = (await readDriveState(deps.db))?.user_folders[uid];
  if (folders) {
    const kinds: Array<[MediaKind, string]> = [
      ['lecture', folders.lectures_id],
      ['recording', folders.recordings_id],
    ];
    for (const [kind, folderId] of kinds) {
      try {
        const children = await deps.drive.listChildren(folderId);
        for (const file of children) {
          add({ uid, accountKind, kind, fileId: file.id, path: folderPath(kind, uid, file.name), docPath: docPathForFile(kind, uid, file.name) });
        }
      } catch (error) {
        if (isNotFound(error)) {
          continue; // 폴더째 이미 없다: 지울 파일도 없다.
        }
        listingFailures += 1;
        if (isAuthFailure(error)) {
          deps.guard.markFailed();
        }
        log({ stage: 'account_media_list', status: 'error', extra: { kind, error: errorCode(error) } }, logOptions);
      }
    }
  }

  for (const row of await deps.db.list(lecturesCollectionPath(uid))) {
    const fileId = stringField(row.data.drive_file_id);
    if (fileId === null) {
      continue;
    }
    let docPath: string | null;
    try {
      docPath = lectureDocPath(uid, row.id);
    } catch {
      docPath = null; // 날짜가 아닌 문서 ID: 파일은 지우고 메타 정리는 하지 않는다.
    }
    add({
      uid,
      accountKind,
      kind: 'lecture',
      fileId,
      path: stringField(row.data.drive_path) ?? folderPath('lecture', uid, row.id),
      docPath,
    });
  }

  for (const call of await deps.db.list(`${ACCOUNTS_COLLECTION}/${uid}/calls`)) {
    let docPath: string;
    try {
      docPath = recordingDocPath(uid, call.id);
    } catch {
      continue; // ULID가 아닌 문서 ID: 녹음 경로가 될 수 없다.
    }
    const meta = await deps.db.get(docPath);
    const fileId = meta === null ? null : stringField(meta.drive_file_id);
    if (meta === null || fileId === null) {
      continue;
    }
    add({ uid, accountKind, kind: 'recording', fileId, path: stringField(meta.drive_path) ?? folderPath('recording', uid, call.id), docPath });
  }

  const targets = [...byId.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.fileId < b.fileId ? -1 : 1));
  return { targets, listingFailures };
}

/**
 * API-06의 미디어 쪽: 그 사용자 드라이브 파일을 지금 모두 영구 삭제한다(휴지통에 남기지 않는다).
 * 파일마다 `deleteDriveFile`(성공 감사 `delete` 1건, 메타가 있으면 `drive_file_id`·`drive_path`·`expires_at`(강의는 `playable`도) 비우기 1건,
 * 실패면 감사 fail 1건)을 쓴다. 강의 `script_text`·전사 같은 텍스트 문서는 건드리지 않는다.
 * 파일 하나라도 못 지우거나 폴더를 읽지 못하거나 대상 수집이 실패하면 그 자리에서 `DRIVE_DELETE_FAILED`를 올린다(계정 삭제는 사용자가 다시 부를 수 없으므로
 * 3회 누적을 기다리지 않는다). 경보 detail에는 uid 해시 앞 8자·건수·사유만 쓴다. 계정 잠금은 호출자가 이 함수보다 먼저 한다.
 */
export async function deleteAllUserMedia(deps: MediaDeps, account: AccountRef): Promise<DeleteAllResult> {
  assertSafeSegment(account.uid, 'uid');
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  let targets: AccountMediaTarget[] = [];
  let listingFailures = 0;
  let collectFailed = false;
  try {
    ({ targets, listingFailures } = await collectTargets(deps, account));
  } catch (error) {
    // 대상 수집(Firestore 읽기 등)이 통째로 실패: 지울 파일을 모르므로 경보만 올리고 끝낸다(계정은 호출자가 이미 잠갔다).
    collectFailed = true;
    log({ stage: 'account_media_collect', status: 'error', extra: { error: error instanceof Error ? error.name : 'unknown_error' } }, logOptions);
  }
  const result: DeleteAllResult = {
    total: targets.length,
    deleted: 0,
    alreadyGone: 0,
    failed: listingFailures + (collectFailed ? 1 : 0),
    listingFailed: listingFailures > 0 || collectFailed,
    alerted: false,
  };

  for (const target of targets) {
    const { docPath } = target;
    try {
      const outcome = await deleteDriveFile(deps, target, {
        successAction: 'delete',
        ...(docPath !== null ? { afterDelete: () => clearExpiredMeta(deps, { ...target, docPath }) } : {}),
      });
      if (outcome.status === 'failed') {
        result.failed += 1;
        result.alerted ||= outcome.alerted;
      } else if (outcome.status === 'deleted') {
        result.deleted += 1;
      } else {
        result.alreadyGone += 1;
      }
    } catch (error) {
      // 드라이브 삭제 뒤 메타 정리나 감사 쓰기가 실패한 경우. 다음 파일은 계속 지운다.
      result.failed += 1;
      log({ stage: 'account_media_delete', status: 'error', extra: { kind: target.kind, error: error instanceof Error ? error.name : 'unknown_error' } }, logOptions);
    }
  }

  if (result.failed > 0) {
    const reason = collectFailed ? 'collect_failed' : result.listingFailed ? 'list_failed' : 'delete_failed';
    const alert = await deps.raiseAlert(
      'DRIVE_DELETE_FAILED',
      account.accountKind,
      `account_delete uid=${uidHash8(account.uid)} failed=${result.failed} total=${result.total} reason=${reason}`,
    );
    result.alerted ||= alert.created;
  }

  log(
    {
      stage: 'account_media_delete',
      status: result.failed > 0 ? 'error' : 'ok',
      account_kind: account.accountKind,
      extra: { total: result.total, deleted: result.deleted, already_gone: result.alreadyGone, failed: result.failed },
    },
    logOptions,
  );
  return result;
}
