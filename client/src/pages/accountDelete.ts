import type { DeleteAccountResponse } from '../../../shared/types/api';
import { ApiRequestError } from '../lib/api';

/** API-06 요청 본문. 서버는 `{confirm:true}`만 받는다(strict). */
export const DELETE_ACCOUNT_BODY = { confirm: true } as const;

export const DELETE_ACCOUNT_PATH = '/api/account/delete';

/** 계정 삭제 확인 모달의 상태. 닫힘 → 확인 대기 → 삭제 중(요청 보냄) → 성공하면 /login으로 이동, 실패하면 오류와 함께 확인 대기로 돌아간다. */
export type DeleteModalState = { phase: 'closed' } | { phase: 'confirm'; error: string | null } | { phase: 'deleting' };

export const DELETE_MODAL_CLOSED: DeleteModalState = { phase: 'closed' };

/** 삭제 버튼: 모달을 연다. 이미 열려 있거나 삭제 중이면 그대로. */
export function openDeleteModal(state: DeleteModalState): DeleteModalState {
  return state.phase === 'closed' ? { phase: 'confirm', error: null } : state;
}

/** 취소(또는 Esc): 삭제 요청을 보내는 중이 아니면 닫는다. 요청 중에는 닫지 않는다. */
export function cancelDeleteModal(state: DeleteModalState): DeleteModalState {
  return state.phase === 'deleting' ? state : DELETE_MODAL_CLOSED;
}

/** 확인 버튼: 확인 대기일 때만 삭제 중으로 넘어간다(두 번 눌러도 요청은 한 번). */
export function beginDelete(state: DeleteModalState): DeleteModalState {
  return state.phase === 'confirm' ? { phase: 'deleting' } : state;
}

export function failDelete(message: string): DeleteModalState {
  return { phase: 'confirm', error: message };
}

export interface AccountDeleteDeps {
  post: (path: string, body: typeof DELETE_ACCOUNT_BODY) => Promise<DeleteAccountResponse>;
  navigate: (path: string) => void;
}

export type AccountDeleteOutcome = { ok: true } | { ok: false; message: string };

/**
 * POST /api/account/delete {confirm:true}를 부르고, 성공(202)하면 /login으로 보낸다.
 * 실패하면 이동하지 않고 한국어 오류 문구를 돌려준다. 서버는 잠금을 먼저 하므로, 드라이브 삭제가 실패해도 계정은 이미 닫혀 있다.
 */
export async function deleteAccount(deps: AccountDeleteDeps): Promise<AccountDeleteOutcome> {
  try {
    await deps.post(DELETE_ACCOUNT_PATH, DELETE_ACCOUNT_BODY);
  } catch (error) {
    return { ok: false, message: error instanceof ApiRequestError ? error.messageKo : '계정을 삭제하지 못했습니다. 잠시 뒤 다시 시도해 주세요.' };
  }
  deps.navigate('/login');
  return { ok: true };
}
