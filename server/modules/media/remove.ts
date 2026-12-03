import type { AccountKind } from '../../../shared/types/common.js';
import { log } from '../../logger.js';
import { DELETE_FAIL_ALERT_THRESHOLD, countDeleteFailures, writeMediaAudit } from './audit.js';
import { errorCode, isAuthFailure, isNotFound } from './errors.js';
import type { MediaKind } from './paths.js';
import type { MediaDeps } from './types.js';

export interface DeleteTarget {
  uid: string;
  accountKind: AccountKind;
  kind: MediaKind;
  path: string;
  fileId: string;
}

export type DeleteOutcome =
  | { status: 'deleted' | 'already_gone' }
  | { status: 'failed'; failCount: number; alerted: boolean };

export interface DeleteOptions {
  /** 지운 뒤 남기는 성공 감사의 종류. 만료 삭제는 'expire', 새 본으로 바뀐 옛 파일 삭제 등은 'delete'. */
  successAction: 'delete' | 'expire';
  /** 드라이브 삭제가 끝난 뒤 성공 감사 전에 부른다(메타데이터 정리). 던지면 감사를 쓰지 않고 호출자에게 전달한다. */
  afterDelete?: () => Promise<void>;
}

/**
 * 드라이브 파일을 영구 삭제한다(휴지통만 남기지 않는다). 이미 없거나(404) 휴지통에 있는 파일도 같은 호출로 끝난다.
 * 실패하면 MediaAudit `delete` fail 1건을 쓰고, 그 파일의 delete fail 건수가 3에 이르면 `DRIVE_DELETE_FAILED`를 올린다(같은 날짜·코드 경보는 1건).
 * 실패한 삭제는 호출자가 다음 `media/run`에서 다시 시도한다(메타가 남아 있으므로 같은 대상이 다시 잡힌다).
 * 인증 거부(401)면 업로드·재생 프록시를 막는 `DriveAuthGuard`를 켜고 `DRIVE_AUTH_FAILED`를 올린다.
 */
export async function deleteDriveFile(deps: MediaDeps, target: DeleteTarget, options: DeleteOptions): Promise<DeleteOutcome> {
  let status: 'deleted' | 'already_gone' = 'deleted';
  try {
    await deps.drive.deleteForever(target.fileId);
  } catch (error) {
    if (isNotFound(error)) {
      status = 'already_gone';
    } else {
      return recordDeleteFailure(deps, target, error);
    }
  }
  if (options.afterDelete) {
    await options.afterDelete();
  }
  await writeMediaAudit(deps.db, deps.clock, {
    uid: target.uid,
    kind: target.kind,
    action: options.successAction,
    path: target.path,
    driveFileId: target.fileId,
    result: 'ok',
    error: status === 'already_gone' ? 'already_gone' : null,
  });
  return { status };
}

async function recordDeleteFailure(deps: MediaDeps, target: DeleteTarget, error: unknown): Promise<DeleteOutcome> {
  const code = errorCode(error);
  if (isAuthFailure(error)) {
    deps.guard.markFailed();
    await deps.raiseAlert('DRIVE_AUTH_FAILED', target.accountKind, 'drive credentials rejected during delete');
  }
  await writeMediaAudit(deps.db, deps.clock, {
    uid: target.uid,
    kind: target.kind,
    action: 'delete',
    path: target.path,
    driveFileId: target.fileId,
    result: 'fail',
    error: code,
  });
  const failCount = await countDeleteFailures(deps.db, target.fileId);
  let alerted = false;
  if (failCount >= DELETE_FAIL_ALERT_THRESHOLD) {
    const alert = await deps.raiseAlert('DRIVE_DELETE_FAILED', target.accountKind, `delete failed ${failCount} times kind=${target.kind}`);
    alerted = alert.created;
  }
  log(
    { stage: 'media_delete', status: 'error', extra: { kind: target.kind, error: code, fail_count: failCount } },
    { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) },
  );
  return { status: 'failed', failCount, alerted };
}
