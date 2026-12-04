import type { LectureViewResponse, LectureViewStatus } from '../../../shared/types/api.js';
import type { KstDate } from '../../../shared/types/common.js';
import type { DailyLecture, LectureJob } from '../../../shared/types/entities.js';
import type { Db } from '../../lib/firestore.js';
import { DailyLectureSchema, LectureJobSchema } from '../../lib/schema/index.js';
import { lectureDocPath, lectureJobDocPath } from './paths.js';

/** 강의 파일을 지금 재생할 수 있는가: `playable` + 드라이브 파일 있음 + 만료 전(만료 시각이 있으면). */
export function lectureAudioPlayable(lecture: DailyLecture, now: Date): boolean {
  return (
    lecture.playable &&
    lecture.drive_file_id !== null &&
    (lecture.expires_at === null || lecture.expires_at.toMillis() > now.getTime())
  );
}

function viewStatus(lecture: DailyLecture | null, job: LectureJob | null): LectureViewStatus {
  const busy = job !== null && (job.status === 'pending' || job.status === 'generating');
  if (lecture === null) return busy ? 'pending' : 'none';
  return busy ? 'generating' : 'ready';
}

/**
 * API-22 본문. 읽기 2회(강의·잡), 쓰기 0, 생성 잡을 시작하지 않는다.
 * 퀴즈는 문항 글과 답만 싣는다(실수 ID는 내보내지 않는다).
 */
export async function loadLectureView(db: Pick<Db, 'get'>, uid: string, date: KstDate, now: Date): Promise<LectureViewResponse> {
  const [lectureData, jobData] = await Promise.all([db.get(lectureDocPath(uid, date)), db.get(lectureJobDocPath(uid, date))]);
  const lecture = lectureData === null ? null : (DailyLectureSchema.parse(lectureData) as DailyLecture);
  const job = jobData === null ? null : (LectureJobSchema.parse(jobData) as LectureJob);
  const status = viewStatus(lecture, job);
  if (lecture === null) return { status, playable: false, quiz_items: [], version_no: 0 };
  return {
    status,
    playable: lectureAudioPlayable(lecture, now),
    script_text: lecture.script_text,
    quiz_items: lecture.quiz_items.slice(0, 3).map((item) => ({ prompt_ko: item.prompt_ko, expected_phrase: item.expected_phrase })),
    version_no: lecture.version_no,
  };
}

/** API-23이 흘릴 파일. 강의가 없거나 재생할 수 없으면 null(404). 읽기 1회, 쓰기 0. */
export async function loadPlayableLecture(
  db: Pick<Db, 'get'>,
  uid: string,
  date: KstDate,
  now: Date,
): Promise<{ fileId: string; bytes: number } | null> {
  const data = await db.get(lectureDocPath(uid, date));
  if (data === null) return null;
  const lecture = DailyLectureSchema.parse(data) as DailyLecture;
  if (!lectureAudioPlayable(lecture, now) || lecture.drive_file_id === null || lecture.audio_bytes === 0) return null;
  return { fileId: lecture.drive_file_id, bytes: lecture.audio_bytes };
}
