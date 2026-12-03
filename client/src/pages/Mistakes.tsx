import { useCallback, useEffect, useState } from 'react';
import type { MistakeResponse, MistakesResponse, MistakeView } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';

export const MISTAKE_CATEGORY_LABELS: Record<MistakeView['category'], string> = {
  grammar: '문법',
  blocked: '말 막힘',
  korean_fallback: '한국어로 대신함',
  too_simple: '더 자연스럽게',
};

export const MISTAKE_STATUS_LABELS: Record<MistakeView['status'], string> = {
  due_lecture: '아침 강의 대기',
  due_call: '다시 말해 보기 대기',
  graduated: '익힘',
  dismissed: '제외함',
};

type Filter = 'all' | MistakeView['status'];

function MistakeRow({ mistake, onChanged }: { mistake: MistakeView; onChanged: (next: MistakeView | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [natural, setNatural] = useState(mistake.natural_phrase);
  const [reason, setReason] = useState(mistake.reason_ko);
  const [message, setMessage] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    try {
      const result = await api<MistakeResponse>(`/api/mistakes/${mistake.mistake_id}`, {
        method: 'PATCH',
        body: { natural_phrase: natural, reason_ko: reason },
      });
      setEditing(false);
      setMessage(null);
      onChanged(result.mistake);
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '저장하지 못했습니다.');
    }
  };

  const dismiss = async (): Promise<void> => {
    try {
      await api(`/api/mistakes/${mistake.mistake_id}/dismiss`, { method: 'POST', body: {} });
      onChanged({ ...mistake, status: 'dismissed' });
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '제외하지 못했습니다.');
    }
  };

  return (
    <li>
      <p>
        <strong>{MISTAKE_CATEGORY_LABELS[mistake.category]}</strong> · {MISTAKE_STATUS_LABELS[mistake.status]}
        {mistake.origin === 'interrupted' ? ' · 끊긴 통화에서 나옴' : ''}
      </p>
      <p>내가 한 말: {mistake.user_phrase}</p>
      {editing ? (
        <>
          <label>
            자연스러운 표현 <input value={natural} onChange={(event) => setNatural(event.target.value)} maxLength={300} />
          </label>
          <label>
            이유 <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
          </label>
          <button type="button" onClick={() => void save()} disabled={natural.trim() === ''}>
            저장
          </button>
          <button type="button" onClick={() => setEditing(false)}>
            취소
          </button>
        </>
      ) : (
        <>
          <p>자연스러운 표현: {mistake.natural_phrase}</p>
          {mistake.reason_ko !== '' && <p>이유: {mistake.reason_ko}</p>}
          <button type="button" onClick={() => setEditing(true)}>
            고치기
          </button>
          {mistake.status !== 'dismissed' && (
            <button type="button" onClick={() => void dismiss()}>
              실수가 아니에요(제외)
            </button>
          )}
        </>
      )}
      {message !== null && <p role="alert">{message}</p>}
    </li>
  );
}

/** 실수 화면(/mistakes): 목록·상태별 보기·정답과 이유 고치기·제외·내보내기(API-16~19). */
export function Mistakes() {
  const [filter, setFilter] = useState<Filter>('all');
  const [mistakes, setMistakes] = useState<MistakeView[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback((next: Filter) => {
    const query = next === 'all' ? '' : `?status=${next}`;
    api<MistakesResponse>(`/api/mistakes${query}`).then(
      (response) => setMistakes(response.mistakes),
      (error: unknown) => {
        if (error instanceof ApiRequestError && error.status === 401) {
          navigate('/login');
        } else {
          setMessage(error instanceof ApiRequestError ? error.messageKo : '실수 목록을 불러오지 못했습니다.');
        }
      },
    );
  }, []);

  useEffect(() => load(filter), [filter, load]);

  const replace = (id: string, next: MistakeView | null): void => {
    setMistakes((current) => (current ?? []).flatMap((item) => (item.mistake_id !== id ? [item] : next ? [next] : [])));
  };

  return (
    <main>
      <h1>내 실수</h1>
      <p>
        <a href="/" onClick={(event) => { event.preventDefault(); navigate('/'); }}>홈</a> ·{' '}
        <a href="/asked-phrases" onClick={(event) => { event.preventDefault(); navigate('/asked-phrases'); }}>물어본 표현</a> ·{' '}
        <a href="/api/mistakes/export" download>
          내보내기(JSON)
        </a>
      </p>
      <label>
        보기{' '}
        <select value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
          <option value="all">전체</option>
          {(Object.keys(MISTAKE_STATUS_LABELS) as Array<MistakeView['status']>).map((status) => (
            <option key={status} value={status}>
              {MISTAKE_STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </label>
      {message !== null && <p role="alert">{message}</p>}
      {mistakes === null ? (
        <p>불러오는 중…</p>
      ) : mistakes.length === 0 ? (
        <p>아직 기록된 실수가 없어요.</p>
      ) : (
        <ul>
          {mistakes.map((mistake) => (
            <MistakeRow key={mistake.mistake_id} mistake={mistake} onChanged={(next) => replace(mistake.mistake_id, next)} />
          ))}
        </ul>
      )}
    </main>
  );
}
