import { verifyUploaded, type VerifyFailReason } from '../../adapters/drive/googleDriveStore.js';
import type { AccountKind } from '../../../shared/types/common.js';
import { recordOrphan, writeMediaAudit } from './audit.js';
import type { MediaKind } from './paths.js';
import type { MediaDeps } from './types.js';

export interface VerifyTarget {
  uid: string;
  accountKind: AccountKind;
  kind: MediaKind;
  path: string;
  fileId: string;
  /** 올리려던 파일의 바이트 수와 SHA-256(Firestore 메타에 적힌 값). */
  bytes: number;
  sha256: string;
}

export type VerifyOutcome = { ok: true } | { ok: false; reason: VerifyFailReason; deleted: boolean };

/**
 * 업로드한 파일을 검증한다: `files.get` 바이트 수, SHA-256(`DRIVE_VERIFY_SHA256_MODE`, 현재 required: 값이 없어도 실패),
 * Range 처음 16KB가 206, 휴지통 아님(순서는 어댑터의 `verifyUploaded`). 하나라도 어긋나면 올린 파일을 그 자리에서 영구 삭제한다.
 * 결과마다 MediaAudit `verify` 1건. 삭제까지 실패해 파일이 남으면 고아 파일로 기록한다(로그 + 감사만, `ORPHAN_ALERT_CODE`가 null).
 */
export async function verifyUpload(deps: MediaDeps, target: VerifyTarget): Promise<VerifyOutcome> {
  const result = await verifyUploaded(deps.drive, target.fileId, { size: target.bytes, sha256: target.sha256 });
  await writeMediaAudit(deps.db, deps.clock, {
    uid: target.uid,
    kind: target.kind,
    action: 'verify',
    path: target.path,
    driveFileId: target.fileId,
    result: result.ok ? 'ok' : 'fail',
    error: result.ok ? null : result.reason,
    bytes: target.bytes,
  });
  if (result.ok) {
    return result;
  }
  if (!result.deleted) {
    await recordOrphan(
      deps.db,
      deps.clock,
      { uid: target.uid, kind: target.kind, path: target.path, driveFileId: target.fileId, reason: 'orphan_delete_failed', bytes: target.bytes },
      deps.sink ? { sink: deps.sink } : {},
    );
  }
  await deps.raiseAlert('DRIVE_VERIFY_FAILED', target.accountKind, `verify_failed reason=${result.reason} kind=${target.kind}`);
  return result;
}
