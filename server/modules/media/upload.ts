import { Timestamp } from 'firebase-admin/firestore';
import type { VerifyFailReason } from '../../adapters/drive/googleDriveStore.js';
import { DriveStoreError } from '../../adapters/drive/types.js';
import { assertOwnedKeys, txUpdateValidated, type OwnedPatch, type TxContext } from '../../lib/firestore.js';
import { CallRecordingSchema, DailyLectureSchema } from '../../lib/schema/index.js';
import { log } from '../../logger.js';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { CallRecording, DailyLecture } from '../../../shared/types/entities.js';
import { writeMediaAudit } from './audit.js';
import { errorCode, isAuthFailure, isRateLimitDeferral } from './errors.js';
import { ensureUserFolderId } from './folders.js';
import {
  AUDIO_BITRATE_KBPS,
  AUDIO_SAMPLE_RATE_HZ,
  MAX_AUDIO_BYTES,
  MP3_MIME,
  assertSafeSegment,
  computeExpiresAt,
  lectureDocPath,
  lectureDrivePath,
  lectureFileName,
  recordingDocPath,
  recordingDrivePath,
  recordingFileName,
} from './paths.js';
import type { MediaDeps } from './types.js';
import { verifyUpload } from './verify.js';

/** 시간 예산(요청 안 백오프)을 넘긴 429·403 속도 제한은 이 만큼 뒤로 미룬다(박스 폴러의 10분 틱). */
export const RATE_LIMIT_RETRY_DELAY_MS = 10 * 60 * 1000;

interface UploadCommon {
  uid: string;
  accountKind: AccountKind;
  /** 파일 이름에 들어가는 날짜(강의 날짜 또는 통화 날짜). */
  date: KstDate;
  /** 이미 인코딩된 192k MP3의 로컬 경로. */
  localPath: string;
  /** 파일 바이트 수와 SHA-256(소문자 16진수). 검증 때 드라이브 쪽 값과 대조한다. */
  bytes: number;
  sha256: string;
}

export type UploadInput =
  | (UploadCommon & { kind: 'lecture'; versionNo: number })
  | (UploadCommon & { kind: 'recording'; callId: string });

export interface UploadOk {
  status: 'ok';
  fileId: string;
  drivePath: string;
  bytes: number;
  uploadedAt: Date;
  verifiedAt: Date;
  /** 올린 날(KST) D의 D+14일 04:00(KST). */
  expiresAt: Date;
}

export type UploadFailReason = VerifyFailReason | 'too_large' | 'invalid_input' | 'drive_auth_failed' | 'upload_error';

export type UploadResult =
  | UploadOk
  | { status: 'deferred'; nextRetryAt: Date }
  | { status: 'failed'; reason: UploadFailReason };

/** 설명(`description`) 7항목: uid, 날짜, 종류, 비트레이트, 표본 추출률, 바이트 수, SHA-256. */
export function buildDescription(input: Pick<UploadInput, 'uid' | 'date' | 'kind' | 'bytes' | 'sha256'>): string {
  return [
    `uid=${input.uid}`,
    `date=${input.date}`,
    `kind=${input.kind}`,
    `bitrate_kbps=${AUDIO_BITRATE_KBPS}`,
    `sample_rate_hz=${AUDIO_SAMPLE_RATE_HZ}`,
    `bytes=${input.bytes}`,
    `sha256=${input.sha256}`,
  ].join('\n');
}

function targetOf(input: UploadInput): { name: string; path: string } {
  return input.kind === 'lecture'
    ? { name: lectureFileName(input.date, input.versionNo), path: lectureDrivePath(input.uid, input.date, input.versionNo) }
    : { name: recordingFileName(input.date, input.callId), path: recordingDrivePath(input.uid, input.date, input.callId) };
}

/**
 * 드라이브에 올리고 검증한다(재개 가능 업로드만, 공개 권한 없음). 성공하면 메타데이터에 쓸 값을 돌려주고,
 * 쓰기는 소유 모듈(강의 ready 커밋의 `lectureMediaFields`/`writeLectureMedia`, 녹음의 `writeRecordingMedia`)이 한다.
 * - 인증이 막힌 상태면 `MediaError('DRIVE_AUTH_FAILED')`.
 * - 429·403 속도 제한이 어댑터의 요청 안 백오프 시간 예산을 넘기면 `deferred` + `nextRetryAt`(호출 쪽이 `next_retry_at`에 기록).
 * - 검증 실패 파일은 그 자리에서 영구 삭제된다(고아 파일 0건).
 * 업로드·검증마다 MediaAudit 1건씩.
 */
export async function uploadMedia(deps: MediaDeps, input: UploadInput): Promise<UploadResult> {
  deps.guard.assertUsable();
  assertSafeSegment(input.uid, 'uid');
  const { name, path } = targetOf(input);
  const audit = (action: 'upload', result: 'ok' | 'fail', error: string | null, fileId: string | null, bytes: number | null): Promise<string> =>
    writeMediaAudit(deps.db, deps.clock, { uid: input.uid, kind: input.kind, action, path, driveFileId: fileId, result, error, bytes });

  if (!Number.isInteger(input.bytes) || input.bytes < 1 || !/^[0-9a-f]{64}$/.test(input.sha256)) {
    await audit('upload', 'fail', 'invalid_input', null, null);
    return { status: 'failed', reason: 'invalid_input' };
  }
  if (input.bytes > MAX_AUDIO_BYTES[input.kind]) {
    await audit('upload', 'fail', 'too_large', null, input.bytes);
    return { status: 'failed', reason: 'too_large' };
  }

  let uploaded: { id: string; size: number };
  try {
    const parentId = await ensureUserFolderId(deps, input.uid, input.kind);
    uploaded = await deps.drive.uploadResumable(input.localPath, {
      name,
      parentId,
      description: buildDescription(input),
      mime: MP3_MIME,
    });
  } catch (error) {
    return handleUploadError(deps, input, error, audit);
  }
  const uploadedAt = deps.clock.now();
  await audit('upload', 'ok', null, uploaded.id, uploaded.size);

  const verified = await verifyUpload(deps, {
    uid: input.uid,
    accountKind: input.accountKind,
    kind: input.kind,
    path,
    fileId: uploaded.id,
    bytes: input.bytes,
    sha256: input.sha256,
  });
  if (!verified.ok) {
    return { status: 'failed', reason: verified.reason };
  }
  return {
    status: 'ok',
    fileId: uploaded.id,
    drivePath: path,
    bytes: uploaded.size,
    uploadedAt,
    verifiedAt: deps.clock.now(),
    expiresAt: computeExpiresAt(uploadedAt),
  };
}

async function handleUploadError(
  deps: MediaDeps,
  input: UploadInput,
  error: unknown,
  audit: (action: 'upload', result: 'ok' | 'fail', error: string | null, fileId: string | null, bytes: number | null) => Promise<string>,
): Promise<UploadResult> {
  const code = errorCode(error);
  await audit('upload', 'fail', code, null, input.bytes);
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  if (isRateLimitDeferral(error)) {
    log({ stage: 'media_upload', status: 'deferred', extra: { kind: input.kind, error: code } }, logOptions);
    return { status: 'deferred', nextRetryAt: new Date(deps.clock.now().getTime() + RATE_LIMIT_RETRY_DELAY_MS) };
  }
  if (isAuthFailure(error)) {
    deps.guard.markFailed();
    await deps.raiseAlert('DRIVE_AUTH_FAILED', input.accountKind, 'drive credentials rejected during upload');
    return { status: 'failed', reason: 'drive_auth_failed' };
  }
  if (error instanceof DriveStoreError && error.code === 'invalid_input') {
    return { status: 'failed', reason: 'invalid_input' };
  }
  log({ stage: 'media_upload', status: 'error', extra: { kind: input.kind, error: code } }, logOptions);
  await deps.raiseAlert('DRIVE_UPLOAD_FAILED', input.accountKind, `upload failed kind=${input.kind}`);
  return { status: 'failed', reason: 'upload_error' };
}

type LectureMediaKeys = 'drive_file_id' | 'drive_path' | 'drive_uploaded_at' | 'drive_verified_at' | 'playable' | 'expires_at';
const LECTURE_MEDIA_KEYS: readonly LectureMediaKeys[] = [
  'drive_file_id',
  'drive_path',
  'drive_uploaded_at',
  'drive_verified_at',
  'playable',
  'expires_at',
];

/** 강의 `ready` 커밋(LectureModule 트랜잭션)이 문서에 합치는, MediaModule 소유 필드 6개. */
export function lectureMediaFields(ok: UploadOk): OwnedPatch<DailyLecture, LectureMediaKeys> {
  return {
    drive_file_id: ok.fileId,
    drive_path: ok.drivePath,
    drive_uploaded_at: Timestamp.fromDate(ok.uploadedAt),
    drive_verified_at: Timestamp.fromDate(ok.verifiedAt),
    playable: true,
    expires_at: Timestamp.fromDate(ok.expiresAt),
  };
}

/** 이미 있는 강의 문서의 미디어 필드만 갱신한다(트랜잭션 안, 모든 읽기를 끝낸 뒤 호출). */
export function writeLectureMedia(ctx: TxContext, uid: string, date: KstDate, ok: UploadOk): void {
  const patch = lectureMediaFields(ok);
  assertOwnedKeys(patch, LECTURE_MEDIA_KEYS);
  txUpdateValidated(ctx.tx, DailyLectureSchema, lectureDocPath(uid, date), patch);
}

type RecordingMediaKeys = 'upload_status' | 'upload_attempts' | 'next_retry_at' | 'drive_file_id' | 'drive_path' | 'drive_uploaded_at' | 'expires_at';
const RECORDING_MEDIA_KEYS: readonly RecordingMediaKeys[] = [
  'upload_status',
  'upload_attempts',
  'next_retry_at',
  'drive_file_id',
  'drive_path',
  'drive_uploaded_at',
  'expires_at',
];

/** 녹음 업로드 성공 기록(`upload_status=verified`). `attempts`는 이번을 포함한 시도 횟수. 문서는 S3-1이 만든 뒤여야 한다. */
export function writeRecordingMedia(ctx: TxContext, uid: string, callId: string, ok: UploadOk, attempts: number): void {
  const patch: OwnedPatch<CallRecording, RecordingMediaKeys> = {
    upload_status: 'verified',
    upload_attempts: attempts,
    next_retry_at: null,
    drive_file_id: ok.fileId,
    drive_path: ok.drivePath,
    drive_uploaded_at: Timestamp.fromDate(ok.uploadedAt),
    expires_at: Timestamp.fromDate(ok.expiresAt),
  };
  assertOwnedKeys(patch, RECORDING_MEDIA_KEYS);
  txUpdateValidated(ctx.tx, CallRecordingSchema, recordingDocPath(uid, callId), patch);
}

/** 녹음 업로드가 속도 제한으로 미뤄졌을 때 `next_retry_at`과 시도 횟수를 기록한다(`upload_status`는 `upload_pending` 그대로). */
export function writeRecordingDeferral(ctx: TxContext, uid: string, callId: string, nextRetryAt: Date, attempts: number): void {
  const patch: OwnedPatch<CallRecording, 'upload_attempts' | 'next_retry_at'> = {
    upload_attempts: attempts,
    next_retry_at: Timestamp.fromDate(nextRetryAt),
  };
  assertOwnedKeys(patch, RECORDING_MEDIA_KEYS);
  txUpdateValidated(ctx.tx, CallRecordingSchema, recordingDocPath(uid, callId), patch);
}
