import { useEffect, useState } from 'react';
import type { AskedPhrasesResponse, AskedPhraseView } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';

/** 「물어본 표현」 화면(/asked-phrases, API-20). 실수와 따로 보여 주고 졸업·강의 재료로 쓰지 않는다. */
export function AskedPhrases() {
  const [items, setItems] = useState<AskedPhraseView[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api<AskedPhrasesResponse>('/api/asked-phrases').then(
      (response) => setItems(response.asked_phrases),
      (error: unknown) => {
        if (error instanceof ApiRequestError && error.status === 401) {
          navigate('/login');
        } else {
          setMessage(error instanceof ApiRequestError ? error.messageKo : '물어본 표현을 불러오지 못했습니다.');
        }
      },
    );
  }, []);

  return (
    <main>
      <h1>물어본 표현</h1>
      <p>
        <a href="/" onClick={(event) => { event.preventDefault(); navigate('/'); }}>홈</a> ·{' '}
        <a href="/mistakes" onClick={(event) => { event.preventDefault(); navigate('/mistakes'); }}>내 실수</a>
      </p>
      {message !== null && <p role="alert">{message}</p>}
      {items === null ? (
        <p>불러오는 중…</p>
      ) : items.length === 0 ? (
        <p>통화 중에 영어 표현을 물어보면 여기에 모여요.</p>
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.id}>
              <p>{item.korean_text}</p>
              <p>
                <strong>{item.english_phrase}</strong>
              </p>
              <p>
                <a href={`/calls/${item.call_id}`} onClick={(event) => { event.preventDefault(); navigate(`/calls/${item.call_id}`); }}>
                  그 통화 보기
                </a>
              </p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
