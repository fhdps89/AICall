import type { PrepareCallResponse } from '../../../shared/types/api.js';

// 빠른 시작(S5-2). 홈 진입 → GET /api/home(세션 쿠키 선검증, 401이면 로그인) → POST /api/calls/prepare(지시서 사전 조립).
// 서버 확인(홈 응답과 prepare 결과)이 끝나기 전에는 통화 버튼을 누를 수 없다.

export type HomeCheck = 'pending' | 'ok' | 'error';

/** prepare 결과. `failed`는 상한·동의 외의 실패(네트워크·5xx)로, 통화 시작이 지시서를 직접 만들면 되므로 막지 않는다. */
export type PrepareState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'ok'; response: PrepareCallResponse }
  | { kind: 'blocked'; status: number; messageKo: string }
  | { kind: 'failed' }
  | { kind: 'unauthorized' };

export interface CallButtonInput {
  home: HomeCheck;
  consentRequired: boolean;
  prepare: PrepareState;
}

export interface CallButtonView {
  disabled: boolean;
  label: string;
  /** 버튼 옆 안내(없으면 null). */
  note: string | null;
}

export const CALL_BUTTON_LABEL = '통화 시작';
export const CALL_BUTTON_CHECKING_LABEL = '서버 확인 중…';

/** 홈 통화 버튼 상태(순수 함수). 서버가 확인해 준 경우(홈 ok + prepare 끝)에만 누를 수 있다. */
export function callButtonState(input: CallButtonInput): CallButtonView {
  if (input.home !== 'ok') {
    return { disabled: true, label: input.home === 'pending' ? CALL_BUTTON_CHECKING_LABEL : CALL_BUTTON_LABEL, note: null };
  }
  if (input.consentRequired) {
    return { disabled: true, label: CALL_BUTTON_LABEL, note: null };
  }
  switch (input.prepare.kind) {
    case 'idle':
    case 'pending':
    case 'unauthorized':
      return { disabled: true, label: CALL_BUTTON_CHECKING_LABEL, note: null };
    case 'blocked':
      return { disabled: true, label: CALL_BUTTON_LABEL, note: input.prepare.messageKo };
    case 'ok':
    case 'failed':
      return { disabled: false, label: CALL_BUTTON_LABEL, note: null };
  }
}

/** `ApiRequestError`(lib/api)와 같은 모양의 HTTP 오류. 이 파일은 DOM 없이 시험하려고 lib/api를 가져오지 않는다. */
function httpError(error: unknown): { status: number; messageKo: string } | null {
  if (typeof error !== 'object' || error === null) return null;
  const { status, messageKo } = error as { status?: unknown; messageKo?: unknown };
  return typeof status === 'number' && typeof messageKo === 'string' ? { status, messageKo } : null;
}

/** API-09를 부르고 결과를 버튼 상태로 바꾼다. 403·429는 막고, 401은 로그인으로, 그 밖의 실패는 막지 않는다. */
export async function prewarmCall(post: () => Promise<PrepareCallResponse>): Promise<PrepareState> {
  try {
    return { kind: 'ok', response: await post() };
  } catch (error) {
    const http = httpError(error);
    if (http !== null) {
      if (http.status === 401) return { kind: 'unauthorized' };
      if (http.status === 403 || http.status === 429) return { kind: 'blocked', status: http.status, messageKo: http.messageKo };
    }
    return { kind: 'failed' };
  }
}
