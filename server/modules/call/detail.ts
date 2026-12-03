import { Timestamp } from 'firebase-admin/firestore';
import type { CallDetailResponse } from '../../../shared/types/api.js';
import type { CallRecording, CallSession, Transcript } from '../../../shared/types/entities.js';
import type { Db } from '../../lib/firestore.js';
import { CallRecordingSchema, CallSessionSchema, TranscriptSchema } from '../../lib/schema/index.js';
import { recordingDocPath } from '../media/paths.js';
import { callDocPath, transcriptDocPath } from './paths.js';

const iso = (value: Timestamp | null): string | null => (value === null ? null : value.toDate().toISOString());

/** 파일이 아직 재생 가능한가: 검증됨 + 드라이브 파일 있음 + 만료 전. */
export function isPlayable(recording: CallRecording, now: Date): boolean {
  return (
    recording.upload_status === 'verified' &&
    recording.drive_file_id !== null &&
    recording.expires_at !== null &&
    recording.expires_at.toMillis() > now.getTime()
  );
}

/** 본인 통화 한 건의 읽기 전용 보기(API-14). 경로가 세션 uid 아래라 남의 `call_id`는 자연히 null(404)이다. 쓰기 0건. */
export async function loadCallDetail(db: Pick<Db, 'get'>, uid: string, callId: string, now: Date): Promise<CallDetailResponse | null> {
  const callData = await db.get(callDocPath(uid, callId));
  if (callData === null) return null;
  const call = CallSessionSchema.parse(callData) as CallSession;
  const transcriptData = await db.get(transcriptDocPath(uid, callId));
  const recordingData = await db.get(recordingDocPath(uid, callId));
  const transcript = transcriptData === null ? null : (TranscriptSchema.parse(transcriptData) as Transcript);
  const recording = recordingData === null ? null : (CallRecordingSchema.parse(recordingData) as CallRecording);
  return {
    session: {
      call_id: call.call_id,
      curriculum_id: call.curriculum_id,
      status: call.status,
      end_reason: call.end_reason,
      started_at: iso(call.started_at) as string,
      ended_at: iso(call.ended_at),
      duration_sec: call.duration_sec,
      qualified: call.qualified,
      user_turns: call.user_turns,
    },
    transcript:
      transcript === null
        ? null
        : { source: transcript.source, turns: transcript.turns.map((turn) => ({ ...turn })) },
    recording:
      recording === null
        ? null
        : {
            upload_status: recording.upload_status,
            playable: isPlayable(recording, now),
            tracks: recording.tracks,
            duration_sec: recording.duration_sec,
            expires_at: iso(recording.expires_at),
          },
  };
}

/** API-15용: 재생 가능한 녹음의 드라이브 파일 ID와 크기. 없거나 미업로드·만료면 null. */
export async function loadPlayableRecording(
  db: Pick<Db, 'get'>,
  uid: string,
  callId: string,
  now: Date,
): Promise<{ fileId: string; bytes: number } | null> {
  const data = await db.get(recordingDocPath(uid, callId));
  if (data === null) return null;
  const recording = CallRecordingSchema.parse(data) as CallRecording;
  if (!isPlayable(recording, now) || recording.drive_file_id === null) return null;
  return { fileId: recording.drive_file_id, bytes: recording.audio_bytes };
}
