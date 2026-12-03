import { useEffect, useRef, useState } from 'react';
import type { HomeResponse } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { hasNavigatedInApp, navigate } from '../lib/router';
import { CURRICULUM_LABELS } from './Onboarding';

export function Home() {
  const [home, setHome] = useState<HomeResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const reported = useRef(false);
  // 로그인 팝업 등을 거쳐 앱 안에서 넘어온 경우 performance.now()에는 앞 화면 시간이 섞이므로 홈이 마운트된 시점부터 잰다.
  const mountedAt = useRef(performance.now());
  const hardLoad = useRef(!hasNavigatedInApp());

  useEffect(() => {
    api<HomeResponse>('/api/home').then(setHome, (error: unknown) => {
      if (error instanceof ApiRequestError && error.status === 401) {
        navigate('/login');
      } else if (error instanceof ApiRequestError && error.status === 404) {
        navigate('/onboarding');
      } else {
        setMessage(error instanceof ApiRequestError ? error.messageKo : '홈을 불러오지 못했습니다.');
      }
    });
  }, []);

  // 홈이 그려진 시간을 한 번만 서버에 알린다. 페이지를 새로 연 경우는 페이지 시작부터, 앱 안에서 넘어온 경우는 홈 마운트부터 잰 ms다.
  // 실패해도 화면에는 영향이 없다.
  useEffect(() => {
    if (home !== null && !reported.current) {
      reported.current = true;
      const elapsed = hardLoad.current ? performance.now() : performance.now() - mountedAt.current;
      api('/api/home/seen', { method: 'POST', body: { t_home_ready_ms: Math.round(elapsed) } }).catch(() => undefined);
    }
  }, [home]);

  if (message !== null) {
    return (
      <main>
        <p role="alert">{message}</p>
      </main>
    );
  }
  if (home === null) {
    return (
      <main>
        <p>불러오는 중…</p>
      </main>
    );
  }

  return (
    <main>
      <h1>원콜</h1>
      <p>수업 목록: {CURRICULUM_LABELS[home.active_curriculum]}</p>
      {home.curriculum_done ? (
        <p>이 목록의 수업을 모두 마쳤어요.</p>
      ) : (
        <p>
          다음 수업 {home.next_lesson_index + 1}과{home.lesson_title_en ? `: ${home.lesson_title_en}` : ''}
        </p>
      )}
      {home.consent_required && (
        <p role="status">
          통화를 시작하려면 녹음 동의가 필요해요. <a href="/settings" onClick={(event) => { event.preventDefault(); navigate('/settings'); }}>설정에서 동의하기</a>
        </p>
      )}
      {home.usage_remaining_sec !== null && <p>오늘 남은 통화 시간 {Math.floor(home.usage_remaining_sec / 60)}분 {home.usage_remaining_sec % 60}초</p>}
      <button type="button" disabled={home.consent_required} onClick={() => navigate('/call')}>
        통화 시작
      </button>
      <p>
        <a href="/mistakes" onClick={(event) => { event.preventDefault(); navigate('/mistakes'); }}>내 실수</a> ·{' '}
        <a href="/asked-phrases" onClick={(event) => { event.preventDefault(); navigate('/asked-phrases'); }}>물어본 표현</a> ·{' '}
        <a href="/settings" onClick={(event) => { event.preventDefault(); navigate('/settings'); }}>설정</a>
      </p>
    </main>
  );
}
