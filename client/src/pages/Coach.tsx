import { useCallback, useEffect, useState } from 'react';
import type { CoachCard, CoachChatResponse, CoachPlanResponse, CoachState, PlanChangeView } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';

/** 카드가 열려 있는 시간(서버 QUICK_APPROVE_MAX_AGE_MS와 같은 값). 화면은 남은 시간 표시만 하고 판정은 서버가 한다. */
export const CARD_OPEN_MS = 10 * 60 * 1000;

interface Line {
  role: 'user' | 'coach';
  text: string;
  card?: CoachCard;
}

/**
 * 코치 화면(S5b-1, 경량). 채팅·제안 카드 [승인]/[거절]·10분 빠른 승인(「응」)·되돌리기·기억 삭제·2일 결석/일요일 인사.
 * 화면은 Plan을 직접 쓰지 않는다: 바꾸는 것은 서버 API-32(승인)·API-34(되돌리기)뿐이다. 목록 바꾸기는 설정 화면(API-05).
 */
export function Coach() {
  const [state, setState] = useState<CoachState | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      setState(await api<CoachState>('/api/coach/state'));
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) navigate('/login');
      else if (error instanceof ApiRequestError && error.status === 404) navigate('/onboarding');
      else setMessage(error instanceof ApiRequestError ? error.messageKo : '코치를 불러오지 못했습니다.');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function run<T>(action: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    setMessage(null);
    try {
      return await action();
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '요청을 처리하지 못했습니다.');
      return null;
    } finally {
      setBusy(false);
      void reload();
    }
  }

  async function send(): Promise<void> {
    const body = text.trim();
    if (body.length === 0) return;
    setText('');
    setLines((prev) => [...prev, { role: 'user', text: body }]);
    const res = await run(() =>
      api<CoachChatResponse>('/api/coach/chat', { method: 'POST', body: { text: body, ...(sessionId ? { coach_session_id: sessionId } : {}) } }),
    );
    if (res) {
      setSessionId(res.coach_session_id);
      setLines((prev) => [...prev, { role: 'coach', text: res.reply, ...(res.card ? { card: res.card } : {}) }]);
    }
  }

  async function decide(change: PlanChangeView, action: 'approve' | 'reject'): Promise<void> {
    const res = await run(() => api<CoachPlanResponse | undefined>(`/api/coach/changes/${change.change_id}/${action}`, { method: 'POST', body: {} }));
    if (res !== null) {
      const note =
        action === 'approve' && res
          ? res.plan.curriculum_done
            ? '적용했어요. 목록을 모두 마쳤어요.'
            : `적용했어요. 다음 수업은 ${res.plan.next_lesson_index + 1}과, 매 통화 ${res.plan.lessons_per_call}과씩이에요.`
          : '제안을 닫았어요. 진도는 그대로예요.';
      setLines((prev) => [...prev, { role: 'coach', text: note }]);
    }
  }

  async function revert(changeId: string): Promise<void> {
    const res = await run(() => api<CoachPlanResponse>(`/api/coach/changes/${changeId}/revert`, { method: 'POST', body: {} }));
    if (res) setLines((prev) => [...prev, { role: 'coach', text: `되돌렸어요. 다음 수업은 ${res.plan.next_lesson_index + 1}과예요.` }]);
  }

  async function forget(memoryId: string): Promise<void> {
    await run(() => api(`/api/coach/memory/${memoryId}`, { method: 'DELETE' }));
  }

  const openIds = new Set((state?.open_cards ?? []).map((c) => c.change_id));

  function renderCard(card: CoachCard) {
    if (card.kind === 'proposal') {
      const isOpen = openIds.has(card.change.change_id);
      const topic = card.topic ?? card.change.topic;
      const approvedTopic =
        card.change.intent === 'add_topic'
          ? (state?.custom_topics ?? []).find((t) => t.change_id === card.change.change_id)
          : undefined;
      return (
        <div role="group" aria-label="제안 카드" style={{ border: '1px solid #ccc', padding: 8, margin: '4px 0' }}>
          <p>{card.change.summary_ko}</p>
          {topic && (
            <div style={{ margin: '6px 0', padding: 6, background: '#f9f9f9' }}>
              <p style={{ margin: 0 }}><strong>{topic.title_en}</strong></p>
              <p style={{ margin: '2px 0' }}>{topic.goal_en}</p>
              <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                {topic.key_phrases_en.map((phrase, idx) => (
                  <li key={idx}>{phrase}</li>
                ))}
              </ul>
            </div>
          )}
          {isOpen ? (
            <>
              <button type="button" disabled={busy} onClick={() => void decide(card.change, 'approve')}>승인</button>{' '}
              <button type="button" disabled={busy} onClick={() => void decide(card.change, 'reject')}>거절</button>
              <p style={{ fontSize: 12 }}>10분 안에 승인하거나 「응」이라고 답해 주세요.</p>
            </>
          ) : approvedTopic ? (
            approvedTopic.revertable ? (
              <button type="button" disabled={busy} onClick={() => void revert(card.change.change_id)}>되돌리기</button>
            ) : (
              <p style={{ fontSize: 12 }}>이미 지난 토픽이에요. 학습 기록으로 남아요.</p>
            )
          ) : (
            <p style={{ fontSize: 12 }}>처리됐거나 만료된 제안이에요.</p>
          )}
        </div>
      );
    }
    if (card.kind === 'undo') {
      return (
        <div role="group" aria-label="되돌리기 카드" style={{ border: '1px solid #ccc', padding: 8, margin: '4px 0' }}>
          <p>{card.text_ko}</p>
          <button type="button" disabled={busy} onClick={() => void revert(card.change_id)}>되돌리기</button>
        </div>
      );
    }
    return (
      <div role="note" style={{ border: '1px solid #eee', padding: 8, margin: '4px 0' }}>
        <strong>{card.title_ko}</strong>
        {card.lines_ko.map((l) => (
          <p key={l}>{l}</p>
        ))}
      </div>
    );
  }

  return (
    <main>
      <h1>코치</h1>
      {state?.greeting.kind !== undefined && state.greeting.kind !== 'none' && <p role="status">{state.greeting.text_ko}</p>}
      {state?.banner.kind !== undefined && state.banner.kind !== 'none' && (
        <p role="status">
          {state.banner.text_ko}
          {state.banner.kind === 'list_completed' && (
            <>
              {' '}
              <a href="/settings" onClick={(e) => { e.preventDefault(); navigate('/settings'); }}>설정으로</a>
            </>
          )}
        </p>
      )}
      {(state?.open_cards ?? [])
        .filter((c) => !lines.some((l) => l.card?.kind === 'proposal' && l.card.change.change_id === c.change_id))
        .map((c) => (
          <div key={c.change_id}>{renderCard({ kind: 'proposal', change: c })}</div>
        ))}
      <section aria-label="대화">
        {lines.map((line, i) => (
          <div key={i}>
            <p>
              <strong>{line.role === 'user' ? '나' : '코치'}</strong>: {line.text}
            </p>
            {line.card && renderCard(line.card)}
          </div>
        ))}
      </section>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input aria-label="메시지" value={text} maxLength={1000} disabled={busy} onChange={(e) => setText(e.target.value)} placeholder="예: 2과 당겨줘, 통화당 2과로 바꿔줘" />
        <button type="submit" disabled={busy || text.trim().length === 0}>보내기</button>
      </form>
      <h2>직접 추가한 토픽</h2>
      {(state?.custom_topics ?? []).length === 0 ? (
        <p>아직 없어요. 목록에 없는 주제를 추가하고 싶을 때 코치에게 말해 보세요.</p>
      ) : (
        <ul>
          {(state?.custom_topics ?? []).map((t) => (
            <li key={t.change_id}>
              <strong>{t.lesson_number}과 · {t.title_en}</strong> — {t.goal_en}{' '}
              {t.revertable ? (
                <button type="button" disabled={busy} onClick={() => void revert(t.change_id)}>되돌리기</button>
              ) : (
                <span style={{ fontSize: 12 }}>(이미 지난 토픽)</span>
              )}
              <ul>
                {t.key_phrases_en.map((phrase, idx) => (
                  <li key={idx}>{phrase}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      <h2>코치가 기억하는 것</h2>
      {(state?.memories ?? []).length === 0 ? (
        <p>아직 없어요. 「…기억해 줘」라고 말하면 남겨요.</p>
      ) : (
        <ul>
          {(state?.memories ?? []).map((m) => (
            <li key={m.memory_id}>
              {m.content}{' '}
              <button type="button" disabled={busy} onClick={() => void forget(m.memory_id)}>삭제</button>
            </li>
          ))}
        </ul>
      )}
      <p style={{ fontSize: 12 }}>수업 목록 바꾸기는 설정 화면에서 할 수 있어요. 구글 캘린더 「영어 코치」 일정은 코치가 바꾸지 않습니다.</p>
      {message !== null && <p role="alert">{message}</p>}
      <p>
        <a href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>홈으로</a>
      </p>
    </main>
  );
}
