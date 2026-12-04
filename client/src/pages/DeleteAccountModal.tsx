import { useEffect } from 'react';
import type { DeleteModalState } from './accountDelete';

interface Props {
  state: DeleteModalState;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 계정 삭제 확인 모달. 닫힘이면 아무것도 그리지 않는다. Esc와 취소 버튼으로 닫고, 삭제 중에는 둘 다 막는다. */
export function DeleteAccountModal({ state, onCancel, onConfirm }: Props) {
  const open = state.phase !== 'closed';
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (state.phase === 'closed') {
    return null;
  }
  const deleting = state.phase === 'deleting';
  return (
    <div
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="delete-account-title" style={{ background: '#fff', color: '#000', padding: 16, maxWidth: 360, borderRadius: 8 }}>
        <h2 id="delete-account-title">계정을 삭제할까요?</h2>
        <p>통화 녹음과 강의 파일이 모두 영구 삭제되고 되돌릴 수 없어요. 삭제한 뒤에는 이 계정으로 다시 쓸 수 없어요.</p>
        {state.phase === 'confirm' && state.error !== null && <p role="alert">{state.error}</p>}
        <button type="button" disabled={deleting} onClick={onCancel}>
          취소
        </button>{' '}
        <button type="button" disabled={deleting} onClick={onConfirm}>
          {deleting ? '삭제 중…' : '계정 삭제'}
        </button>
      </div>
    </div>
  );
}
