import { useCallback, useEffect, useState } from 'react';
import { CONSENT_VERSION, RECORDING_CONSENT_TEXT } from '../../../shared/consent';
import type { HomeResponse } from '../../../shared/types/api';
import type { CurriculumId } from '../../../shared/types/common';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';
import { PushSetup } from '../push/PushSetup';
import { DeleteAccountModal } from './DeleteAccountModal';
import { CURRICULUM_LABELS } from './Onboarding';
import {
  DELETE_MODAL_CLOSED,
  beginDelete,
  cancelDeleteModal,
  deleteAccount,
  failDelete,
  openDeleteModal,
  type DeleteModalState,
} from './accountDelete';

export function Settings() {
  const [home, setHome] = useState<HomeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [deleteModal, setDeleteModal] = useState<DeleteModalState>(DELETE_MODAL_CLOSED);

  const reload = useCallback(async (): Promise<void> => {
    try {
      setHome(await api<HomeResponse>('/api/home'));
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        navigate('/login');
      } else if (error instanceof ApiRequestError && error.status === 404) {
        navigate('/onboarding');
      } else {
        setMessage(error instanceof ApiRequestError ? error.messageKo : '설정을 불러오지 못했습니다.');
      }
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      await reload();
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '요청을 처리하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  }

  const cancelDelete = useCallback(() => setDeleteModal(cancelDeleteModal), []);

  async function confirmDelete(): Promise<void> {
    if (deleteModal.phase !== 'confirm') {
      return;
    }
    setDeleteModal(beginDelete);
    const outcome = await deleteAccount({ post: (path, body) => api(path, { method: 'POST', body }), navigate });
    if (!outcome.ok) {
      setDeleteModal(failDelete(outcome.message));
    }
  }

  if (home === null) {
    return (
      <main>
        <p role={message === null ? undefined : 'alert'}>{message ?? '불러오는 중…'}</p>
      </main>
    );
  }

  return (
    <main>
      <h1>설정</h1>
      <h2>수업 목록</h2>
      <p style={{ fontSize: 12 }}>수업 목록은 여기서만 바꿀 수 있어요(코치는 목록을 바꾸지 않아요). 바꿔도 각 목록의 진도는 그대로 남아요.</p>
      {(Object.keys(CURRICULUM_LABELS) as CurriculumId[]).map((id) => (
        <label key={id} style={{ display: 'block' }}>
          <input
            type="radio"
            name="curriculum"
            disabled={busy}
            checked={home.active_curriculum === id}
            onChange={() => void run(() => api('/api/account/curriculum', { method: 'POST', body: { curriculum: id } }))}
          />
          {CURRICULUM_LABELS[id]}
        </label>
      ))}
      <h2>녹음 동의</h2>
      <p>{RECORDING_CONSENT_TEXT}</p>
      <p>현재 상태: {home.consent_required ? '동의하지 않음' : '동의함'}</p>
      {home.consent_required ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => api('/api/account/consent', { method: 'POST', body: { consent_version: CONSENT_VERSION } }))}
        >
          동의하기
        </button>
      ) : (
        <button type="button" disabled={busy} onClick={() => void run(() => api('/api/account/consent/withdraw', { method: 'POST', body: {} }))}>
          동의 철회
        </button>
      )}
      <PushSetup />
      <h2>계정 삭제</h2>
      <p style={{ fontSize: 12 }}>계정을 삭제하면 통화 녹음과 강의 파일이 모두 영구 삭제돼요.</p>
      <button type="button" disabled={busy} onClick={() => setDeleteModal(openDeleteModal)}>
        계정 삭제
      </button>
      <DeleteAccountModal state={deleteModal} onCancel={cancelDelete} onConfirm={() => void confirmDelete()} />
      {message !== null && <p role="alert">{message}</p>}
      <p>
        <a href="/" onClick={(event) => { event.preventDefault(); navigate('/'); }}>홈으로</a>
      </p>
    </main>
  );
}
