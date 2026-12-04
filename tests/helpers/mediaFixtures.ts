import { createHash } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { MockDriveStore, type MockDriveStoreOptions } from '../../server/adapters/mock/mockDriveStore.js';
import { createValidated } from '../../server/lib/firestore.js';
import { CallRecordingSchema, DailyLectureSchema } from '../../server/lib/schema/index.js';
import { lectureDocPath, recordingDocPath } from '../../server/modules/media/paths.js';
import { uploadMedia, writeLectureMedia, writeRecordingMedia, type UploadOk } from '../../server/modules/media/upload.js';
import type { AccountKind } from '../../shared/types/common.js';
import type { CallRecording, DailyLecture } from '../../shared/types/entities.js';
import type { TestEnv } from './createTestEnv.js';

/** 합성 바이트(실제 MP3가 아니다). 크기와 SHA-256만 맞으면 어댑터 검증은 통과한다. */
export const FAKE_AUDIO = Buffer.from('FAKE_AUDIO_BYTES_FOR_S1_4_TESTS_'.repeat(64));
export const FAKE_AUDIO_SHA256 = createHash('sha256').update(FAKE_AUDIO).digest('hex');
export const FAKE_CALL_ID = '01HZZZZZZZZZZZZZZZZZZZZZZZ';

/** 어떤 로컬 경로를 읽든 FAKE_AUDIO를 돌려주는 모의 드라이브(디스크를 쓰지 않는다). */
export function makeDrive(options: MockDriveStoreOptions = {}): MockDriveStore {
  return new MockDriveStore({ readFile: async () => FAKE_AUDIO, ...options });
}

export function makeLecture(uid: string, date: string, overrides: Partial<DailyLecture> = {}): DailyLecture {
  const now = Timestamp.fromDate(new Date('2026-12-02T19:30:00.000Z'));
  return {
    lecture_id: `${uid}_${date}`,
    uid,
    date,
    version_no: 1,
    mistake_ids: [],
    script_text: 'FAKE_SCRIPT_TEXT_KEPT_AFTER_EXPIRY',
    audio_mime: 'audio/mpeg',
    audio_bitrate_kbps: 192,
    audio_sample_rate_hz: 44100,
    audio_bytes: FAKE_AUDIO.byteLength,
    audio_sha256: FAKE_AUDIO_SHA256,
    audio_duration_sec: 360,
    drive_file_id: null,
    drive_path: null,
    drive_uploaded_at: null,
    drive_verified_at: null,
    expires_at: null,
    playable: false,
    quiz_items: [],
    delivered_at: null,
    delivered_channel: null,
    delivery_skipped: null,
    opened_at: null,
    played_at: null,
    completed_at: null,
    downloaded_at: null,
    created_at: now,
    ...overrides,
  };
}

export function makeRecording(callId: string, overrides: Partial<CallRecording> = {}): CallRecording {
  return {
    call_id: callId,
    audio_mime: 'audio/mpeg',
    audio_bitrate_kbps: 192,
    audio_sample_rate_hz: 44100,
    audio_bytes: FAKE_AUDIO.byteLength,
    audio_sha256: FAKE_AUDIO_SHA256,
    duration_sec: 120,
    tracks: 'mixed',
    upload_status: 'upload_pending',
    upload_attempts: 0,
    next_retry_at: null,
    drive_file_id: null,
    drive_path: null,
    drive_uploaded_at: null,
    expires_at: null,
    created_at: Timestamp.fromDate(new Date('2026-12-02T19:30:00.000Z')),
    ...overrides,
  };
}

/** 계정(kind 기본 test) + 강의 문서를 만들고, 파일을 올려 검증한 뒤 강의 문서의 미디어 필드를 커밋한다. */
export async function seedUploadedLecture(
  env: TestEnv,
  uid: string,
  date: string,
  options: { versionNo?: number; kind?: AccountKind; seedAccount?: boolean } = {},
): Promise<UploadOk> {
  if (options.seedAccount !== false) {
    await env.seedAccount({ uid, kind: options.kind ?? 'test' });
  }
  const versionNo = options.versionNo ?? 1;
  await createValidated(env.store, DailyLectureSchema, lectureDocPath(uid, date), makeLecture(uid, date, { version_no: versionNo }));
  const result = await uploadMedia(env.mediaDeps(), {
    kind: 'lecture',
    uid,
    accountKind: options.kind ?? 'test',
    date,
    versionNo,
    localPath: '/tmp/fake-lecture.mp3',
    bytes: FAKE_AUDIO.byteLength,
    sha256: FAKE_AUDIO_SHA256,
  });
  if (result.status !== 'ok') {
    throw new Error(`seed upload failed: ${JSON.stringify(result)}`);
  }
  await env.store.runTransaction(async (tx) => {
    writeLectureMedia({ tx, clock: env.clock }, uid, date, result);
  });
  return result;
}

/** 통화 녹음 문서를 만들고 올려 검증한 뒤 `upload_status=verified`로 커밋한다(문서는 S3-1이 만들지만 시험에서는 직접 시딩). */
export async function seedUploadedRecording(
  env: TestEnv,
  uid: string,
  callId: string,
  date: string,
  options: { kind?: AccountKind; seedAccount?: boolean } = {},
): Promise<UploadOk> {
  if (options.seedAccount !== false) {
    await env.seedAccount({ uid, kind: options.kind ?? 'test' });
  }
  await createValidated(env.store, CallRecordingSchema, recordingDocPath(uid, callId), makeRecording(callId));
  const result = await uploadMedia(env.mediaDeps(), {
    kind: 'recording',
    uid,
    accountKind: options.kind ?? 'test',
    date,
    callId,
    localPath: '/tmp/fake-recording.mp3',
    bytes: FAKE_AUDIO.byteLength,
    sha256: FAKE_AUDIO_SHA256,
  });
  if (result.status !== 'ok') {
    throw new Error(`seed upload failed: ${JSON.stringify(result)}`);
  }
  await env.store.runTransaction(async (tx) => {
    writeRecordingMedia({ tx, clock: env.clock }, uid, callId, result, 1);
  });
  return result;
}

/** 저장소에 쌓인 문서 중 컬렉션 경로가 `prefix`로 시작하는 것의 데이터(검사용). */
export function docsUnder(env: TestEnv, collection: string): Array<Record<string, unknown>> {
  return env.store
    .paths()
    .filter((path) => path.startsWith(`${collection}/`) && path.slice(collection.length + 1).split('/').length === 1)
    .map((path) => env.store.peek(path) as Record<string, unknown>);
}

/** 이 하네스가 만든 MediaAudit 행(시간순이 아니라 문서 ID 순). */
export function auditRows(env: TestEnv): Array<Record<string, unknown>> {
  return docsUnder(env, 'media_audit');
}

export function opsAlertCodes(env: TestEnv): string[] {
  return docsUnder(env, 'ops_alerts').map((doc) => String(doc.code));
}

/** 성공한 쓰기가 MediaModule이 소유한 위치(또는 공용 운영 경보)에만 닿았는지. 그 밖의 경로가 있으면 목록으로 돌려준다. */
export function foreignWrites(env: TestEnv): string[] {
  const allowed = [
    /^media_audit\/[^/]+$/,
    /^system_state\/drive$/,
    /^ops_alerts\/[^/]+$/,
    /^accounts\/[^/]+\/lectures\/[^/]+$/,
    /^accounts\/[^/]+\/calls\/[^/]+\/recording\/main$/,
    // S4-2: `/internal/jobs/*`는 호출마다 `last_internal_run_at`을 갱신한다(LectureModule, 라우터 `internalJob`).
    /^system_state\/main$/,
  ];
  // 계정 문서 생성은 시딩(seedAccount)이다. 미디어 모듈이 계정 문서를 쓰면 create가 아닌 쓰기로 걸린다.
  const isSeed = (write: { op: string; path: string }): boolean => write.op === 'create' && /^accounts\/[^/]+$/.test(write.path);
  return env.store.writes.filter((write) => !isSeed(write) && !allowed.some((pattern) => pattern.test(write.path))).map((write) => write.path);
}
