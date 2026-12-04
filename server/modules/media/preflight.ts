import { Timestamp } from 'firebase-admin/firestore';
import { DRIVE_VERIFY_SHA256_MODE } from '../../adapters/drive/googleDriveStore.js';
import type { DriveStore } from '../../adapters/drive/types.js';
import { assertOwnedKeys, txUpdateValidated, type Db, type OwnedPatch } from '../../lib/firestore.js';
import { kstAt } from '../../lib/kstDate.js';
import { DailyLectureSchema } from '../../lib/schema/index.js';
import { log } from '../../logger.js';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { DailyLecture } from '../../../shared/types/entities.js';
import { writeMediaAudit } from './audit.js';
import { errorCode, isAuthFailure } from './errors.js';
import { MEDIA_AUDIT_COLLECTION } from './paths.js';
import type { MediaDeps } from './types.js';

/** 프리플라이트 한 대상의 확인 시도 횟수(최초 포함, [제안치]). 서버 타이머를 쓰지 않으므로 같은 요청 안에서 곧바로 다시 확인한다. */
export const PREFLIGHT_ATTEMPTS = 3;
/** Range 확인 범위: 처음 16KB(0..16383). 업로드 검증과 같다. */
const PREFLIGHT_RANGE_END_BYTE = 16_383;
const DAY_MS = 24 * 60 * 60 * 1000;

export type PreflightFailReason =
  | 'trashed'
  | 'size_mismatch'
  | 'sha256_unavailable'
  | 'sha256_mismatch'
  | 'range_not_206'
  | 'verify_error';

export interface PreflightTarget {
  uid: string;
  accountKind: AccountKind;
  /** `accounts/{uid}/lectures/{date}` */
  docPath: string;
  /** 드라이브 경로(감사용). */
  path: string;
  fileId: string;
  /** DailyLecture `audio_bytes`·`audio_sha256`(메타 일치 확인 기준). */
  bytes: number;
  sha256: string;
}

export type PreflightOutcome =
  | { result: 'ok'; attempts: number }
  | { result: 'fail'; attempts: number; reason: PreflightFailReason }
  /** 드라이브 인증이 거부됐다. 파일 문제로 보지 않으므로 감사·`playable`을 건드리지 않고 다음 틱에 다시 본다. */
  | { result: 'auth_blocked'; attempts: number };

type CheckResult = { ok: true } | { ok: false; reason: PreflightFailReason; auth: boolean; error: string | null };

function discard(body: NodeJS.ReadableStream): void {
  const stream = body as { resume?: () => void; destroy?: () => void; on?: (event: string, fn: () => void) => void };
  stream.on?.('error', () => undefined);
  if (typeof stream.destroy === 'function') stream.destroy();
  else stream.resume?.();
}

/**
 * 한 번 확인한다(지우지 않는다): 휴지통 아님 → 크기 일치 → SHA-256 일치(`DRIVE_VERIFY_SHA256_MODE`) → Range 처음 16KB가 206.
 * 업로드 검증(`verifyUploaded`)과 같은 순서지만, 이미 배포 대상인 파일이라 실패해도 삭제하지 않는다.
 */
async function checkOnce(drive: DriveStore, target: PreflightTarget): Promise<CheckResult> {
  try {
    const meta = await drive.getMeta(target.fileId);
    if (meta.trashed) return { ok: false, reason: 'trashed', auth: false, error: null };
    if (meta.size !== target.bytes) return { ok: false, reason: 'size_mismatch', auth: false, error: null };
    if (DRIVE_VERIFY_SHA256_MODE === 'required') {
      if (meta.sha256 === null) return { ok: false, reason: 'sha256_unavailable', auth: false, error: null };
      if (meta.sha256.toLowerCase() !== target.sha256.toLowerCase()) return { ok: false, reason: 'sha256_mismatch', auth: false, error: null };
    }
    const range = await drive.readRange(target.fileId, { start: 0, end: PREFLIGHT_RANGE_END_BYTE });
    discard(range.body);
    if (range.status !== 206) return { ok: false, reason: 'range_not_206', auth: false, error: null };
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'verify_error', auth: isAuthFailure(error), error: errorCode(error) };
  }
}

type PlayableKeys = 'playable';

/** 확인 실패 시 `playable=false`(MediaModule 소유 필드). 그 사이 재생성으로 다른 파일이 되었으면 건드리지 않는다. */
async function markUnplayable(db: Db, target: PreflightTarget): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const current = await tx.get(target.docPath);
    if (current === null || current.drive_file_id !== target.fileId || current.playable !== true) return false;
    const patch: OwnedPatch<DailyLecture, PlayableKeys> = { playable: false };
    assertOwnedKeys(patch, ['playable']);
    txUpdateValidated(tx, DailyLectureSchema, target.docPath, patch);
    return true;
  });
}

/**
 * API-41 대상 하나의 프리플라이트. 실패하면 같은 요청에서 `PREFLIGHT_ATTEMPTS`번까지 다시 확인하고,
 * 끝 결과를 `MediaAudit(preflight)` 1건으로 남긴다. 최종 실패면 `playable=false` + `DRIVE_VERIFY_FAILED`(날짜당 1건).
 * 인증 거부는 파일 문제가 아니므로 차단을 켜고 `DRIVE_AUTH_FAILED`만 올린 뒤 `auth_blocked`로 돌려준다.
 */
export async function preflightLecture(deps: MediaDeps, target: PreflightTarget): Promise<PreflightOutcome> {
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  let last: CheckResult = { ok: false, reason: 'verify_error', auth: false, error: null };
  let attempts = 0;
  while (attempts < PREFLIGHT_ATTEMPTS) {
    attempts += 1;
    last = await checkOnce(deps.drive, target);
    if (last.ok) break;
    if (last.auth) {
      deps.guard.markFailed();
      await deps.raiseAlert('DRIVE_AUTH_FAILED', target.accountKind, 'preflight auth_failed');
      log({ stage: 'lecture_preflight', status: 'error', extra: { error: 'auth_failed', attempts } }, logOptions);
      return { result: 'auth_blocked', attempts };
    }
  }
  await writeMediaAudit(deps.db, deps.clock, {
    uid: target.uid,
    kind: 'lecture',
    action: 'preflight',
    path: target.path,
    driveFileId: target.fileId,
    result: last.ok ? 'ok' : 'fail',
    error: last.ok ? null : last.error ?? last.reason,
    bytes: target.bytes,
  });
  if (last.ok) return { result: 'ok', attempts };
  await markUnplayable(deps.db, target);
  await deps.raiseAlert('DRIVE_VERIFY_FAILED', target.accountKind, `preflight_failed reason=${last.reason}`);
  log({ stage: 'lecture_preflight', status: 'error', extra: { error: last.reason, attempts } }, logOptions);
  return { result: 'fail', attempts, reason: last.reason };
}

/**
 * 그 날짜(KST 00:00~24:00)에 남은 프리플라이트 감사의 파일별 마지막 결과. 쓰기 없음(GET /internal/status도 쓴다).
 * `media_audit`을 `at` 범위 질의 1번으로 읽고 `action=preflight`만 남긴다.
 */
export async function preflightResultsFor(db: Pick<Db, 'list'>, date: KstDate): Promise<Map<string, 'ok' | 'fail'>> {
  const startMs = kstAt(date, '00:00').getTime();
  const rows = await db.list(MEDIA_AUDIT_COLLECTION, { field: 'at', op: '>=', value: Timestamp.fromMillis(startMs) });
  const latest = new Map<string, { atMs: number; id: string; result: 'ok' | 'fail' }>();
  for (const row of rows) {
    const data = row.data;
    if (data.action !== 'preflight' || data.kind !== 'lecture' || typeof data.drive_file_id !== 'string') continue;
    const atMs = data.at instanceof Timestamp ? data.at.toMillis() : NaN;
    if (!(atMs >= startMs && atMs < startMs + DAY_MS)) continue;
    const result = data.result === 'ok' ? 'ok' : 'fail';
    const prev = latest.get(data.drive_file_id);
    // 같은 밀리초면 ULID(문서 ID) 순서가 나중 것.
    if (!prev || atMs > prev.atMs || (atMs === prev.atMs && row.id > prev.id)) {
      latest.set(data.drive_file_id, { atMs, id: row.id, result });
    }
  }
  return new Map([...latest].map(([fileId, value]) => [fileId, value.result]));
}
