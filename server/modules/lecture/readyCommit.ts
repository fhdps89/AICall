import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { DailyLecture, LectureJob, Mistake, QuizItem } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { assertTransition } from '../../domain/stateMachines.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type Db } from '../../lib/firestore.js';
import { lectureJobKey } from '../../lib/keys.js';
import { DailyLectureSchema, LectureJobSchema, MistakeSchema } from '../../lib/schema/index.js';
import { txReadUsage } from '../call/dailyLimit.js';
import { AUDIO_BITRATE_KBPS, AUDIO_SAMPLE_RATE_HZ, MP3_MIME } from '../media/paths.js';
import { lectureMediaFields, writeLectureMedia, type UploadOk } from '../media/upload.js';
import { txAssertLease, type Lease } from './lease.js';
import { lectureDocPath, lectureJobDocPath, mistakeDocPath } from './paths.js';
import { txIncrementLectureUsage } from './usage.js';

/**
 * ready 커밋(설계서 §4.3·§8): 트랜잭션 1회로
 *  - DailyLecture: 대본·퀴즈·오디오 메타(LectureModule 필드) + `playable`·`drive_*`·`drive_verified_at`·`expires_at`(MediaModule 함수 `lectureMediaFields`/`writeLectureMedia`), `version_no`
 *  - 강의에 들어간 실수 `due_lecture → due_call` + `last_lecture_date`(그날 첫 ready 커밋만. 재생성은 실수 상태를 바꾸지 않는다)
 *  - UsageDaily `lecture_success +1`, `tts_sec_success += 최종 길이`
 *  - LectureJob `ready`, `stage=done`, 리스 반납
 * 펜싱: `lease_epoch`가 다르면 아무것도 쓰지 않고 LeaseLostError.
 */

/** 실수 문서에서 LectureModule이 쓰는 필드(§2.4). */
export const MISTAKE_LECTURE_FIELDS = ['status', 'last_lecture_date'] as const;

const LECTURE_OWNED_FIELDS = [
  'lecture_id', 'uid', 'date', 'version_no', 'mistake_ids', 'script_text', 'audio_mime', 'audio_bitrate_kbps',
  'audio_sample_rate_hz', 'audio_bytes', 'audio_sha256', 'audio_duration_sec', 'quiz_items', 'delivered_at',
  'delivered_channel', 'delivery_skipped', 'opened_at', 'played_at', 'completed_at', 'downloaded_at', 'created_at',
] as const;

export interface ReadyCommitInput {
  accountKind: AccountKind;
  versionNo: number;
  scriptText: string;
  quizItems: QuizItem[];
  audio: { bytes: number; sha256: string; durationSec: number };
  upload: UploadOk;
  /** 이번 시도에서 더한 원가. */
  costUsd: number;
}

export interface ReadyCommitResult {
  job: LectureJob;
  lecture: DailyLecture;
  /** 이 커밋 전에 재생 중이던 옛 본(있으면 커밋 뒤 삭제 대상). */
  previous: { driveFileId: string; drivePath: string } | null;
  /** due_call로 넘긴 실수 id. */
  promoted: string[];
}

export async function commitReady(deps: { db: Db; clock: Clock }, lease: Lease, input: ReadyCommitInput): Promise<ReadyCommitResult> {
  const { uid, date } = lease;
  return deps.db.runTransaction(async (tx) => {
    // 읽기 단계
    const job = await txAssertLease(tx, lease);
    const existingData = await tx.get(lectureDocPath(uid, date));
    const existing = existingData === null ? null : (DailyLectureSchema.parse(existingData) as DailyLecture);
    const mistakes: Mistake[] = [];
    if (existing === null) {
      for (const id of job.mistake_ids) {
        const data = await tx.get(mistakeDocPath(uid, id));
        if (data !== null) mistakes.push(MistakeSchema.parse(data) as Mistake);
      }
    }
    const usage = await txReadUsage(tx, uid, date);
    const now = deps.clock.now();
    const nowTs = Timestamp.fromDate(now);

    // 쓰기 단계
    assertTransition('SM-3', 'generating', 'ready');
    const owned = {
      lecture_id: lectureJobKey(uid, date),
      uid,
      date,
      version_no: input.versionNo,
      mistake_ids: job.mistake_ids,
      script_text: input.scriptText,
      audio_mime: MP3_MIME,
      audio_bitrate_kbps: AUDIO_BITRATE_KBPS,
      audio_sample_rate_hz: AUDIO_SAMPLE_RATE_HZ,
      audio_bytes: input.audio.bytes,
      audio_sha256: input.audio.sha256,
      audio_duration_sec: Math.round(input.audio.durationSec * 1000) / 1000,
      quiz_items: input.quizItems,
    };
    let lecture: DailyLecture;
    if (existing === null) {
      const createdOwned = {
        ...owned,
        delivered_at: null,
        delivered_channel: null,
        delivery_skipped: null,
        opened_at: null,
        played_at: null,
        completed_at: null,
        downloaded_at: null,
        created_at: nowTs,
      };
      assertOwnedKeys(createdOwned, LECTURE_OWNED_FIELDS);
      lecture = txCreateValidated(tx, DailyLectureSchema, lectureDocPath(uid, date), { ...createdOwned, ...lectureMediaFields(input.upload) }) as DailyLecture;
    } else {
      assertOwnedKeys(owned, LECTURE_OWNED_FIELDS);
      txUpdateValidated(tx, DailyLectureSchema, lectureDocPath(uid, date), owned);
      writeLectureMedia({ tx, clock: deps.clock }, uid, date, input.upload);
      lecture = { ...existing, ...owned, ...lectureMediaFields(input.upload) } as DailyLecture;
    }

    const promoted: string[] = [];
    for (const mistake of mistakes) {
      if (mistake.status !== 'due_lecture' || mistake.origin !== 'normal_call') continue;
      assertTransition('SM-2', 'due_lecture', 'due_call', { origin: mistake.origin });
      const patch = { status: 'due_call' as const, last_lecture_date: date };
      assertOwnedKeys(patch, MISTAKE_LECTURE_FIELDS);
      txUpdateValidated(tx, MistakeSchema, mistakeDocPath(uid, mistake.mistake_id), patch);
      promoted.push(mistake.mistake_id);
    }

    txIncrementLectureUsage(tx, usage, { uid, date, accountKind: input.accountKind, now, lectureSuccess: 1, ttsSecSuccess: input.audio.durationSec });

    const jobPatch = {
      status: 'ready' as const,
      stage: 'done' as const,
      script_text: input.scriptText,
      quiz_items: input.quizItems,
      lease_until: null,
      next_retry_at: null,
      last_error: null,
      cost_usd: job.cost_usd + Math.max(0, input.costUsd),
      updated_at: nowTs,
    };
    txUpdateValidated(tx, LectureJobSchema, lectureJobDocPath(uid, date), jobPatch);

    const previous =
      existing !== null && existing.drive_file_id !== null && existing.drive_path !== null && existing.drive_file_id !== input.upload.fileId
        ? { driveFileId: existing.drive_file_id, drivePath: existing.drive_path }
        : null;
    return { job: { ...job, ...jobPatch }, lecture, previous, promoted };
  });
}

/** 다음 본 번호(옛 본이 있으면 +1). */
export async function nextVersionNo(db: Pick<Db, 'get'>, uid: string, date: KstDate): Promise<number> {
  const data = await db.get(lectureDocPath(uid, date));
  return data === null ? 1 : (DailyLectureSchema.parse(data) as DailyLecture).version_no + 1;
}
