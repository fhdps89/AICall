import { useEffect, useState } from 'react';
import type { CallDetailResponse } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';

const SPEAKER_LABELS: Record<'user' | 'ai' | 'system_nudge', string> = {
  user: '나',
  ai: '코치',
  system_nudge: '안내',
};

/** 통화 한 건(/calls/:id, API-14·15): 정상 통화 여부, 받아쓰기, 녹음 재생. */
export function CallDetail({ callId }: { callId: string }) {
  const [detail, setDetail] = useState<CallDetailResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api<CallDetailResponse>(`/api/calls/${encodeURIComponent(callId)}`).then(setDetail, (error: unknown) => {
      if (error instanceof ApiRequestError && error.status === 401) {
        navigate('/login');
      } else {
        setMessage(error instanceof ApiRequestError ? error.messageKo : '통화를 불러오지 못했습니다.');
      }
    });
  }, [callId]);

  if (message !== null) {
    return (
      <main>
        <p role="alert">{message}</p>
      </main>
    );
  }
  if (detail === null) {
    return (
      <main>
        <p>불러오는 중…</p>
      </main>
    );
  }
  const { session, transcript, recording } = detail;
  return (
    <main>
      <h1>통화 기록</h1>
      <p>
        <a href="/mistakes" onClick={(event) => { event.preventDefault(); navigate('/mistakes'); }}>내 실수</a>
      </p>
      <p>
        {session.status !== 'reviewed'
          ? '복기 중이에요.'
          : session.qualified
            ? '정상 통화로 기록됐어요. 진도가 올라갔어요.'
            : '3분 미만이거나 중간에 끊긴 통화라 진도에는 넣지 않았어요.'}
      </p>
      {session.duration_sec !== null && <p>통화 길이 {Math.floor(session.duration_sec / 60)}분 {session.duration_sec % 60}초</p>}
      {recording?.playable ? (
        <audio controls preload="none" src={`/api/calls/${encodeURIComponent(callId)}/recording`} />
      ) : recording ? (
        <p>녹음은 아직 재생할 수 없어요.</p>
      ) : null}
      {transcript === null ? (
        <p>받아쓰기가 아직 없어요.</p>
      ) : (
        <>
          {transcript.source === 'live_fallback' && <p role="status">정밀 받아쓰기에 실패해 실수를 찾지 않은 통화예요.</p>}
          <ol>
            {transcript.turns.map((turn) => (
              <li key={turn.seq}>
                <strong>{SPEAKER_LABELS[turn.speaker]}</strong>: {turn.text}
              </li>
            ))}
          </ol>
        </>
      )}
    </main>
  );
}
