import type { KstDate } from '../../../shared/types/common.js';
import { kstAt, kstDate } from '../../lib/kstDate.js';
import { isKstDateString } from '../../lib/schema/common.js';

// 드라이브 평탄 경로 규칙(설계서 §3): 원콜V2/lectures/{uid}/{YYYY-MM-DD}_v{n}.mp3, 원콜V2/recordings/{uid}/{YYYY-MM-DD}_{call_id}.mp3. 날짜 폴더는 없다.
export const DRIVE_ROOT_NAME = '원콜V2';
export const LECTURES_DIR = 'lectures';
export const RECORDINGS_DIR = 'recordings';

export type MediaKind = 'lecture' | 'recording';

/** E-18 system_state/drive (MediaModule 소유). */
export const DRIVE_STATE_PATH = 'system_state/drive';
export const MEDIA_AUDIT_COLLECTION = 'media_audit';
export const ACCOUNTS_COLLECTION = 'accounts';

export const MP3_MIME = 'audio/mpeg' as const;
export const AUDIO_BITRATE_KBPS = 192 as const;
export const AUDIO_SAMPLE_RATE_HZ = 44100 as const;

/** 파일 크기 상한(Part3 §6): 강의 15MB, 녹음 30MB. */
export const MAX_AUDIO_BYTES: Record<MediaKind, number> = {
  lecture: 15 * 1024 * 1024,
  recording: 30 * 1024 * 1024,
};

/** 보관 14일. D일에 만든 파일은 D+14일 04:00(KST) 실행 때 지운다. */
export const RETENTION_DAYS = 14;
export const EXPIRY_TIME_KST = '04:00';
const DAY_MS = 24 * 60 * 60 * 1000;

// uid·call_id는 Drive 폴더·파일 이름이 된다. 경로 조각·따옴표·공백이 섞이면 거부한다(Firebase uid와 ULID는 이 안에 든다).
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

export function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT.test(value)) {
    throw new RangeError(`unsafe ${label} for a drive path segment`);
  }
}

function assertDate(date: string): asserts date is KstDate {
  if (!isKstDateString(date)) {
    throw new RangeError(`invalid KstDate: ${date}`);
  }
}

export function lectureFileName(date: KstDate, versionNo: number): string {
  assertDate(date);
  if (!Number.isInteger(versionNo) || versionNo < 1) {
    throw new RangeError('versionNo must be a positive integer');
  }
  return `${date}_v${versionNo}.mp3`;
}

export function recordingFileName(date: KstDate, callId: string): string {
  assertDate(date);
  assertSafeSegment(callId, 'call_id');
  return `${date}_${callId}.mp3`;
}

export function lectureDrivePath(uid: string, date: KstDate, versionNo: number): string {
  assertSafeSegment(uid, 'uid');
  return `${DRIVE_ROOT_NAME}/${LECTURES_DIR}/${uid}/${lectureFileName(date, versionNo)}`;
}

export function recordingDrivePath(uid: string, date: KstDate, callId: string): string {
  assertSafeSegment(uid, 'uid');
  return `${DRIVE_ROOT_NAME}/${RECORDINGS_DIR}/${uid}/${recordingFileName(date, callId)}`;
}

/** 파일 이름 `{YYYY-MM-DD}_v{n}.mp3` / `{YYYY-MM-DD}_{call_id}.mp3`에서 날짜와 식별자를 뽑는다. 규칙에 안 맞으면 null. */
export function parseMediaFileName(kind: MediaKind, name: string): { date: KstDate; ref: string } | null {
  const match = /^(\d{4}-\d{2}-\d{2})_([A-Za-z0-9_-]{1,128})\.mp3$/.exec(name);
  if (!match || !isKstDateString(match[1] as string)) {
    return null;
  }
  const ref = match[2] as string;
  if (kind === 'lecture' && !/^v[1-9]\d*$/.test(ref)) {
    return null;
  }
  return { date: match[1] as KstDate, ref };
}

/** accounts/{uid}/lectures/{date} (DailyLecture: MediaModule은 drive_*·playable·expires_at만 쓴다). */
export function lectureDocPath(uid: string, date: KstDate): string {
  assertSafeSegment(uid, 'uid');
  assertDate(date);
  return `${ACCOUNTS_COLLECTION}/${uid}/lectures/${date}`;
}

export function lecturesCollectionPath(uid: string): string {
  assertSafeSegment(uid, 'uid');
  return `${ACCOUNTS_COLLECTION}/${uid}/lectures`;
}

/** accounts/{uid}/calls/{call_id}/recording/main (CallRecording 전체가 MediaModule 소유). */
export function recordingDocPath(uid: string, callId: string): string {
  assertSafeSegment(uid, 'uid');
  assertSafeSegment(callId, 'call_id');
  return `${ACCOUNTS_COLLECTION}/${uid}/calls/${callId}/recording/main`;
}

export function mediaAuditPath(auditId: string): string {
  return `${MEDIA_AUDIT_COLLECTION}/${auditId}`;
}

/** 만든 날(KST 날짜) D의 D+14일 04:00(KST). KST는 서머타임이 없어 24시간 단위 덧셈이 벽시계와 같다. */
export function computeExpiresAt(createdAt: Date): Date {
  return new Date(kstAt(kstDate(createdAt), EXPIRY_TIME_KST).getTime() + RETENTION_DAYS * DAY_MS);
}

/** 파일 이름의 날짜 D로 계산한 만료 시각. 실제 만료 시각(업로드 날짜 기준)보다 늦지 않으므로 후보를 거를 때만 쓴다. */
export function expiryLowerBound(nameDate: KstDate): Date {
  return new Date(kstAt(nameDate, EXPIRY_TIME_KST).getTime() + RETENTION_DAYS * DAY_MS);
}
