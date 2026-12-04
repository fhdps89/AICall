import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DeleteAccountModal } from '../../client/src/pages/DeleteAccountModal.js';
import {
  DELETE_ACCOUNT_BODY,
  DELETE_ACCOUNT_PATH,
  DELETE_MODAL_CLOSED,
  beginDelete,
  cancelDeleteModal,
  deleteAccount,
  failDelete,
  openDeleteModal,
  type DeleteModalState,
} from '../../client/src/pages/accountDelete.js';
import { ApiRequestError } from '../../client/src/lib/api.js';

const noop = (): void => undefined;
const html = (state: DeleteModalState): string => renderToStaticMarkup(<DeleteAccountModal state={state} onCancel={noop} onConfirm={noop} />);

describe('S6-2 설정 화면 계정 삭제 모달', () => {
  it('닫힌 상태에서는 모달을 그리지 않고, 삭제 버튼을 누르면 확인 모달이 열린다', () => {
    expect(html(DELETE_MODAL_CLOSED)).toBe('');
    const opened = openDeleteModal(DELETE_MODAL_CLOSED);
    expect(opened).toEqual({ phase: 'confirm', error: null });
    const markup = html(opened);
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('계정을 삭제할까요?');
    expect(markup).toContain('되돌릴 수 없어요');
    expect(markup).toContain('취소');
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain('disabled');
  });

  it('취소하면 요청 없이 닫힌다. 삭제 중에는 취소할 수 없고 두 버튼이 막힌다', () => {
    expect(cancelDeleteModal({ phase: 'confirm', error: null })).toEqual(DELETE_MODAL_CLOSED);
    expect(cancelDeleteModal({ phase: 'confirm', error: '오류' })).toEqual(DELETE_MODAL_CLOSED);
    const deleting = beginDelete(openDeleteModal(DELETE_MODAL_CLOSED));
    expect(deleting).toEqual({ phase: 'deleting' });
    expect(cancelDeleteModal(deleting)).toBe(deleting);
    const markup = html(deleting);
    expect(markup.match(/disabled/g)).toHaveLength(2);
    expect(markup).toContain('삭제 중…');
  });

  it('확인은 확인 대기에서만 삭제 중으로 넘어가 요청이 한 번만 나간다. 닫힌 상태에서는 열리지 않은 채로 둔다', () => {
    expect(beginDelete(DELETE_MODAL_CLOSED)).toEqual(DELETE_MODAL_CLOSED);
    const deleting: DeleteModalState = { phase: 'deleting' };
    expect(beginDelete(deleting)).toBe(deleting);
    expect(openDeleteModal(deleting)).toBe(deleting);
  });

  it('실패하면 오류 문구와 함께 확인 대기로 돌아간다', () => {
    const failed = failDelete('드라이브 파일을 지우지 못했습니다.');
    expect(failed).toEqual({ phase: 'confirm', error: '드라이브 파일을 지우지 못했습니다.' });
    const markup = html(failed);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('드라이브 파일을 지우지 못했습니다.');
    expect(cancelDeleteModal(failed)).toEqual(DELETE_MODAL_CLOSED);
  });
});

describe('S6-2 계정 삭제 API 호출(API-06)', () => {
  it('POST /api/account/delete {confirm:true}를 한 번 부르고 성공하면 /login으로 간다', async () => {
    const order: string[] = [];
    const post = vi.fn(async (_path: string, _body: typeof DELETE_ACCOUNT_BODY) => {
      order.push('post');
      return { status: 'disabled' as const, files_deleted: 3, files_failed: 0 };
    });
    const navigate = vi.fn((_path: string) => {
      order.push('navigate');
    });
    const outcome = await deleteAccount({ post, navigate });
    expect(outcome).toEqual({ ok: true });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/api/account/delete', { confirm: true });
    expect(DELETE_ACCOUNT_PATH).toBe('/api/account/delete');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/login');
    expect(order).toEqual(['post', 'navigate']);
  });

  it('서버 오류는 한국어 문구로 돌려주고 이동하지 않는다', async () => {
    const navigate = vi.fn();
    const post = vi.fn(async () => {
      throw new ApiRequestError(502, 'DRIVE_DELETE_FAILED', '파일을 지우지 못했습니다.');
    });
    expect(await deleteAccount({ post, navigate })).toEqual({ ok: false, message: '파일을 지우지 못했습니다.' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('네트워크 오류 같은 알 수 없는 오류도 기본 문구로 돌려주고 이동하지 않는다', async () => {
    const navigate = vi.fn();
    const post = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const outcome = await deleteAccount({ post, navigate });
    expect(outcome).toEqual({ ok: false, message: '계정을 삭제하지 못했습니다. 잠시 뒤 다시 시도해 주세요.' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('요청 본문은 서버가 strict로 받는 {confirm:true} 하나뿐이다', () => {
    expect(DELETE_ACCOUNT_BODY).toEqual({ confirm: true });
    expect(Object.keys(DELETE_ACCOUNT_BODY)).toEqual(['confirm']);
  });
});
