import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import { createValidated, type Db } from '../../lib/firestore.js';
import { MediaAuditSchema } from '../../lib/schema/index.js';
import { newUlid } from '../../lib/ulid.js';
import { log, type LogOptions } from '../../logger.js';
import type { MediaAudit } from '../../../shared/types/entities.js';
import { MEDIA_AUDIT_COLLECTION, mediaAuditPath, type MediaKind } from './paths.js';

/**
 * 메타데이터와 드라이브 파일이 맞지 않는 「고아 파일」의 경보 코드. 설계서 §3.6 #12: 고정 14코드에 없으므로 `null`이고
 * 로그와 MediaAudit 한 건만 남긴다(`ops_alerts`를 만들지 않는다). 코드를 새로 만들지 않는다.
 */
export const ORPHAN_ALERT_CODE = null;

/** 삭제 실패가 이 횟수에 이르면 `DRIVE_DELETE_FAILED`를 올린다(그 파일의 MediaAudit delete fail 건수로 센다). */
export const DELETE_FAIL_ALERT_THRESHOLD = 3;

export interface AuditEntry {
  uid: string;
  kind: MediaKind;
  action: MediaAudit['action'];
  path: string;
  driveFileId: string | null;
  result: 'ok' | 'fail';
  error?: string | null;
  bytes?: number | null;
  /** 'system' 또는 uid. 기본 'system'. */
  actor?: string;
}

/**
 * MediaAudit 1건을 쓴다(E-15, 생성 전용). 업로드·검증·삭제·만료·프리플라이트·다운로드 실패마다 한 건이고,
 * 재생 Range 요청마다는 쓰지 않는다(GET은 쓰기 0건이라 프록시는 이 함수를 부르지 않는다).
 * `error`에는 오류 코드만 쓴다(메시지·경로·이메일 금지).
 */
export async function writeMediaAudit(db: Db, clock: Clock, entry: AuditEntry): Promise<string> {
  const auditId = newUlid(clock);
  const doc: MediaAudit = {
    audit_id: auditId,
    at: Timestamp.fromDate(clock.now()),
    uid: entry.uid,
    kind: entry.kind,
    action: entry.action,
    path: entry.path,
    drive_file_id: entry.driveFileId,
    actor: entry.actor ?? 'system',
    result: entry.result,
    error: entry.error ?? null,
    bytes: entry.bytes ?? null,
  };
  await createValidated(db, MediaAuditSchema, mediaAuditPath(auditId), doc);
  return auditId;
}

/** 그 드라이브 파일에 대해 기록된 삭제 실패(action=delete, result=fail) 건수. */
export async function countDeleteFailures(db: Db, driveFileId: string): Promise<number> {
  const rows = await db.list(MEDIA_AUDIT_COLLECTION, { field: 'drive_file_id', op: '==', value: driveFileId });
  return rows.filter((row) => row.data.action === 'delete' && row.data.result === 'fail').length;
}

/** 그 드라이브 파일에 대해 이미 고아 파일로 기록한 적이 있는가(같은 파일을 매번 다시 기록하지 않으려고). */
export async function hasOrphanAudit(db: Db, driveFileId: string): Promise<boolean> {
  const rows = await db.list(MEDIA_AUDIT_COLLECTION, { field: 'drive_file_id', op: '==', value: driveFileId });
  return rows.some((row) => row.data.result === 'fail' && typeof row.data.error === 'string' && row.data.error.startsWith('orphan_'));
}

/**
 * 고아 파일을 기록한다: 로그 한 줄 + MediaAudit 한 건. `ORPHAN_ALERT_CODE`가 null이라 `ops_alerts`는 만들지 않고 파일도 지우지 않는다
 * (업로드 직후 메타 커밋 전의 파일일 수 있으므로 판단은 운영자가 한다).
 */
export async function recordOrphan(
  db: Db,
  clock: Clock,
  entry: { uid: string; kind: MediaKind; path: string; driveFileId: string; reason: 'orphan_no_meta' | 'orphan_delete_failed'; bytes?: number | null },
  logOptions: Pick<LogOptions, 'sink'> = {},
): Promise<void> {
  await writeMediaAudit(db, clock, {
    uid: entry.uid,
    kind: entry.kind,
    action: entry.reason === 'orphan_delete_failed' ? 'delete' : 'verify',
    path: entry.path,
    driveFileId: entry.driveFileId,
    result: 'fail',
    error: entry.reason,
    bytes: entry.bytes ?? null,
  });
  log(
    { stage: 'media_orphan', status: 'error', extra: { kind: entry.kind, reason: entry.reason, alert_code: ORPHAN_ALERT_CODE } },
    { clock, ...(logOptions.sink ? { sink: logOptions.sink } : {}) },
  );
}

/**
 * 다운로드 실패 감사(`download_fail`). 재생 Range 요청 자체는 기록하지 않는다. 클라이언트가 실패를 알리는 POST(예: API-28)가 부른다.
 * GET 프록시 장애는 `503` + 로그만이다(§3.6 #2).
 */
export async function recordDownloadFailure(
  db: Db,
  clock: Clock,
  entry: { uid: string; kind: MediaKind; path: string; driveFileId: string | null; error: string },
): Promise<string> {
  return writeMediaAudit(db, clock, {
    uid: entry.uid,
    kind: entry.kind,
    action: 'download_fail',
    path: entry.path,
    driveFileId: entry.driveFileId,
    actor: entry.uid,
    result: 'fail',
    error: entry.error.slice(0, 100),
  });
}
