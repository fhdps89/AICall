import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { CallRecording } from '../../../shared/types/entities.js';
import { assertOwnedKeys, createValidated, txUpdateValidated, type OwnedPatch } from '../../lib/firestore.js';
import { CallRecordingSchema } from '../../lib/schema/index.js';
import { log } from '../../logger.js';
import { MediaError } from './errors.js';
import { MAX_AUDIO_BYTES, recordingDocPath } from './paths.js';
import type { MediaDeps } from './types.js';
import { uploadMedia, writeRecordingDeferral, writeRecordingMedia } from './upload.js';

/**
 * 통화 녹음 업로드·검증·재시도(S3-1). 업로드 실패는 복기를 막지 않는다: 문서는 `upload_pending`으로 남고 `media/run`이 다시 올린다.
 *  - `expires_at`은 업로드에 성공한 때(`UploadOk.expiresAt`) 정한다. 실패한 동안은 null이다.
 *  - 실패하면 `upload_attempts`를 올리고 `next_retry_at`을 10분 뒤로 둔다(박스 폴러 주기).
 *  - `upload_attempts >= 15` 또는 생성 뒤 24시간이 지나면 `upload_failed` + `DRIVE_UPLOAD_FAILED` 경보로 끝낸다([보완 확정안]).
 *  - 녹음이 30MB를 넘으면 문서를 만들지 않는다(커밋 금지).
 *  - 서버 임시 버퍼가 재시작으로 사라져 mp3를 다시 못 만들면 IndexedDB 재전송(API-13)을 기다린다. 이 대기도 시도 횟수와 24시간에 포함된다.
 */

export const MAX_UPLOAD_ATTEMPTS = 15;
export const UPLOAD_RETRY_DELAY_MS = 10 * 60 * 1000;
export const UPLOAD_GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** 이미 만든 mp3(재인코딩하지 않는다). */
export interface RecordingFile {
  localPath: string;
  bytes: number;
  sha256: string;
  durationSec: number;
  tracks: CallRecording['tracks'];
}

/** 호출 쪽(통화 모듈)이 mp3를 내어 주는 통로. 만들 자료가 없으면 null. */
export interface RecordingSource {
  file(): Promise<RecordingFile | null>;
}

export interface RecordingTarget {
  uid: string;
  callId: string;
  accountKind: AccountKind;
  /** 통화 날짜(KST, 파일 이름에 들어간다). */
  date: KstDate;
}

export type RecordingOutcome =
  | { status: 'verified' }
  | { status: 'pending' }
  | { status: 'failed' }
  | { status: 'no_material' }
  | { status: 'too_large' };

type RecordingBodyKeys = 'audio_bytes' | 'audio_sha256' | 'duration_sec' | 'tracks';
const RECORDING_BODY_KEYS: readonly RecordingBodyKeys[] = ['audio_bytes', 'audio_sha256', 'duration_sec', 'tracks'];
type RecordingFailKeys = 'upload_status' | 'upload_attempts' | 'next_retry_at';
const RECORDING_FAIL_KEYS: readonly RecordingFailKeys[] = ['upload_status', 'upload_attempts', 'next_retry_at'];

function logOptions(deps: MediaDeps): { clock: MediaDeps['clock']; sink?: NonNullable<MediaDeps['sink']> } {
  return { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
}

async function readRecording(deps: MediaDeps, uid: string, callId: string): Promise<CallRecording | null> {
  const data = await deps.db.get(recordingDocPath(uid, callId));
  return data === null ? null : (CallRecordingSchema.parse(data) as CallRecording);
}

async function markFailure(deps: MediaDeps, target: RecordingTarget, doc: CallRecording, attempts: number): Promise<RecordingOutcome> {
  const now = deps.clock.now();
  const giveUp = attempts >= MAX_UPLOAD_ATTEMPTS || now.getTime() - doc.created_at.toMillis() > UPLOAD_GIVE_UP_MS;
  const patch: OwnedPatch<CallRecording, RecordingFailKeys> = giveUp
    ? { upload_status: 'upload_failed', upload_attempts: attempts, next_retry_at: null }
    : { upload_attempts: attempts, next_retry_at: Timestamp.fromMillis(now.getTime() + UPLOAD_RETRY_DELAY_MS) };
  assertOwnedKeys(patch, RECORDING_FAIL_KEYS);
  await deps.db.runTransaction(async (tx) => {
    const current = await tx.get(recordingDocPath(target.uid, target.callId));
    if (current === null || current.upload_status !== 'upload_pending') return;
    txUpdateValidated(tx, CallRecordingSchema, recordingDocPath(target.uid, target.callId), patch);
  });
  if (giveUp) {
    await deps.raiseAlert('DRIVE_UPLOAD_FAILED', target.accountKind, `recording upload gave up attempts=${attempts}`);
    log({ stage: 'recording_upload', status: 'upload_failed', call_id: target.callId, account_kind: target.accountKind, extra: { attempts } }, logOptions(deps));
    return { status: 'failed' };
  }
  return { status: 'pending' };
}

/**
 * 녹음 한 건을 올린다(처음이든 재시도든 같은 함수). 이미 `verified`·`upload_failed`면 아무것도 하지 않는다.
 * `retryOnly`가 true면 `next_retry_at`이 아직 안 된 문서는 건드리지 않는다(`media/run`).
 */
export async function ensureRecording(
  deps: MediaDeps,
  target: RecordingTarget,
  source: RecordingSource,
  options: { retryOnly?: boolean } = {},
): Promise<RecordingOutcome> {
  const existing = await readRecording(deps, target.uid, target.callId);
  if (existing?.upload_status === 'verified') return { status: 'verified' };
  if (existing?.upload_status === 'upload_failed') return { status: 'failed' };
  if (existing && options.retryOnly && existing.next_retry_at && existing.next_retry_at.toMillis() > deps.clock.now().getTime()) {
    return { status: 'pending' };
  }

  const file = await source.file();
  if (file === null) {
    if (existing === null) return { status: 'no_material' };
    // 서버 버퍼가 사라졌다. IndexedDB 재전송을 기다리되 시도·24시간 한도는 그대로 센다.
    return markFailure(deps, target, existing, existing.upload_attempts + 1);
  }
  if (file.bytes > MAX_AUDIO_BYTES.recording) {
    log({ stage: 'recording_upload', status: 'too_large', call_id: target.callId, account_kind: target.accountKind, extra: { bytes: file.bytes } }, logOptions(deps));
    return { status: 'too_large' };
  }

  const now = deps.clock.now();
  let doc: CallRecording;
  if (existing === null) {
    doc = {
      call_id: target.callId,
      audio_mime: 'audio/mpeg',
      audio_bitrate_kbps: 192,
      audio_sample_rate_hz: 44100,
      audio_bytes: file.bytes,
      audio_sha256: file.sha256,
      duration_sec: file.durationSec,
      tracks: file.tracks,
      upload_status: 'upload_pending',
      upload_attempts: 0,
      next_retry_at: null,
      drive_file_id: null,
      drive_path: null,
      drive_uploaded_at: null,
      expires_at: null,
      created_at: Timestamp.fromDate(now),
    };
    await createValidated(deps.db, CallRecordingSchema, recordingDocPath(target.uid, target.callId), doc);
  } else {
    doc = existing;
    if (existing.audio_sha256 !== file.sha256) {
      // 올리기 전에 다시 만든 파일이면 메타를 새 파일에 맞춘다.
      const patch: OwnedPatch<CallRecording, RecordingBodyKeys> = {
        audio_bytes: file.bytes,
        audio_sha256: file.sha256,
        duration_sec: file.durationSec,
        tracks: file.tracks,
      };
      assertOwnedKeys(patch, RECORDING_BODY_KEYS);
      await deps.db.runTransaction(async (tx) => {
        const current = await tx.get(recordingDocPath(target.uid, target.callId));
        if (current === null || current.upload_status !== 'upload_pending') return;
        txUpdateValidated(tx, CallRecordingSchema, recordingDocPath(target.uid, target.callId), patch);
      });
    }
  }

  const attempts = doc.upload_attempts + 1;
  let result;
  try {
    result = await uploadMedia(deps, {
      kind: 'recording',
      callId: target.callId,
      uid: target.uid,
      accountKind: target.accountKind,
      date: target.date,
      localPath: file.localPath,
      bytes: file.bytes,
      sha256: file.sha256,
    });
  } catch (error) {
    if (error instanceof MediaError) {
      // 인증이 막혀 있다. 시도 횟수는 올리지 않고 다음 틱으로 미룬다(24시간 한도는 적용).
      return markFailure(deps, target, doc, doc.upload_attempts);
    }
    return markFailure(deps, target, doc, attempts);
  }

  if (result.status === 'ok') {
    await deps.db.runTransaction(async (tx) => {
      const current = await tx.get(recordingDocPath(target.uid, target.callId));
      if (current === null) return;
      writeRecordingMedia({ tx, clock: deps.clock }, target.uid, target.callId, result, attempts);
    });
    log({ stage: 'recording_upload', status: 'verified', call_id: target.callId, account_kind: target.accountKind, extra: { bytes: file.bytes, tracks: file.tracks } }, logOptions(deps));
    return { status: 'verified' };
  }
  if (result.status === 'deferred') {
    await deps.db.runTransaction(async (tx) => {
      const current = await tx.get(recordingDocPath(target.uid, target.callId));
      if (current === null || current.upload_status !== 'upload_pending') return;
      writeRecordingDeferral({ tx, clock: deps.clock }, target.uid, target.callId, result.nextRetryAt, attempts);
    });
    return { status: 'pending' };
  }
  if (result.reason === 'too_large') return { status: 'too_large' };
  return markFailure(deps, target, doc, attempts);
}
