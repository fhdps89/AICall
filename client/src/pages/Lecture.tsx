import { useCallback, useEffect, useRef, useState } from 'react';
import type { LectureEventKind, LectureRegenerateResponse, LectureViewResponse } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';

const REGENERATE_CONFIRM = '오늘 강의를 새로 만들까요? 지금 강의는 새 강의가 준비될 때까지 그대로 들을 수 있어요.';

const STATUS_TEXT: Record<Exclude<LectureViewResponse['status'], 'ready'>, string> = {
  none: '이 날짜에는 강의가 없어요.',
  pending: '강의를 만드는 중이에요. 잠시 뒤에 다시 열어 주세요.',
  generating: '새 강의를 만드는 중이에요. 준비될 때까지 지금 강의를 들을 수 있어요.',
};

/**
 * 강의 페이지(/lecture/:date, S4-3).
 * - 재생은 `<audio>`가 세션 쿠키 프록시(API-23)에서 Range로 받아 바로 재생한다(통째로 받아 둔 뒤 재생하지 않는다).
 * - 열람 이벤트 4종은 서버 API(API-25~28)로만 보낸다. 클라이언트는 Firestore에 쓰지 않는다.
 * - 퀴즈는 화면 안에서만 답을 보여 준다(서버 쓰기 없음). 재생성은 확인 문구 뒤 API-24.
 */
export function Lecture({ date }: { date: string }) {
  const [view, setView] = useState<LectureViewResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [regenState, setRegenState] = useState<'idle' | 'busy'>('idle');
  const [regenMessage, setRegenMessage] = useState<string | null>(null);
  const sent = useRef<Set<LectureEventKind>>(new Set());
  const base = `/api/lectures/${encodeURIComponent(date)}`;

  const sendEvent = useCallback(
    (kind: LectureEventKind): void => {
      if (sent.current.has(kind)) return;
      sent.current.add(kind);
      api(`${base}/${kind}`, { method: 'POST', body: {} }).catch(() => {
        // 기록 실패는 화면을 막지 않는다. 다음 방문에서 다시 보낸다.
        sent.current.delete(kind);
      });
    },
    [base],
  );

  const load = useCallback((): void => {
    api<LectureViewResponse>(base).then(
      (next) => {
        setView(next);
        if (next.status === 'ready' || next.status === 'generating') sendEvent('open');
      },
      (error: unknown) => {
        if (error instanceof ApiRequestError && error.status === 401) {
          navigate('/login');
        } else {
          setMessage(error instanceof ApiRequestError ? error.messageKo : '강의를 불러오지 못했습니다.');
        }
      },
    );
  }, [base, sendEvent]);

  useEffect(load, [load]);

  const regenerate = (): void => {
    if (!window.confirm(REGENERATE_CONFIRM)) return;
    setRegenState('busy');
    setRegenMessage(null);
    api<LectureRegenerateResponse>(`${base}/regenerate`, { method: 'POST', body: { confirm: true } }).then(
      (result) => {
        setRegenState('idle');
        setRegenMessage(result.status === 'ready' ? '새 강의가 준비됐어요.' : '새 강의를 만드는 중이에요. 잠시 뒤에 다시 열어 주세요.');
        load();
      },
      (error: unknown) => {
        setRegenState('idle');
        setRegenMessage(error instanceof ApiRequestError ? error.messageKo : '강의를 다시 만들지 못했어요.');
      },
    );
  };

  if (message !== null) {
    return (
      <main>
        <p role="alert">{message}</p>
      </main>
    );
  }
  if (view === null) {
    return (
      <main>
        <p>불러오는 중…</p>
      </main>
    );
  }
  const hasLecture = view.status === 'ready' || view.status === 'generating';
  return (
    <main>
      <h1>{date} 복습 강의</h1>
      <p>
        <a href="/" onClick={(event) => { event.preventDefault(); navigate('/'); }}>홈</a>
      </p>
      {view.status !== 'ready' && <p role="status">{STATUS_TEXT[view.status]}</p>}
      {hasLecture && (
        view.playable ? (
          <section>
            <audio
              controls
              preload="metadata"
              src={`${base}/audio`}
              onPlay={() => sendEvent('play')}
              onEnded={() => sendEvent('complete')}
            />
            <p>
              <a href={`${base}/audio`} download={`onecall-lecture-${date}.mp3`} onClick={() => sendEvent('download')}>
                mp3 내려받기
              </a>
            </p>
          </section>
        ) : (
          <p role="status">음성은 지금 재생할 수 없어요. 대본으로 복습해 주세요.</p>
        )
      )}
      {view.quiz_items.length > 0 && (
        <section>
          <h2>떠올려 보기</h2>
          <ol>
            {view.quiz_items.map((item, index) => (
              <li key={index}>
                <p>{item.prompt_ko}</p>
                {revealed.has(index) ? (
                  <p>
                    <strong>{item.expected_phrase}</strong>
                  </p>
                ) : (
                  <button type="button" onClick={() => setRevealed(new Set(revealed).add(index))}>
                    정답 보기
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      {view.script_text !== undefined && view.script_text.length > 0 && (
        <details>
          <summary>대본</summary>
          <p style={{ whiteSpace: 'pre-wrap' }}>{view.script_text}</p>
        </details>
      )}
      {view.status === 'ready' && (
        <section>
          <button type="button" disabled={regenState === 'busy'} onClick={regenerate}>
            {regenState === 'busy' ? '다시 만드는 중…' : '강의 다시 만들기'}
          </button>
          {regenMessage !== null && <p role="status">{regenMessage}</p>}
        </section>
      )}
    </main>
  );
}
