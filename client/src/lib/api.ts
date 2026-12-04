import { CSRF_COOKIE_NAME } from '../../../shared/session';
import type { ApiError } from '../../../shared/types/api';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly messageKo: string,
  ) {
    super(code);
    this.name = 'ApiRequestError';
  }
}

const CSRF_HEADER = 'X-CSRF-Token';

/** 로그인 때 서버가 내려 준 csrf_token 쿠키(HttpOnly 아님) 값. 없으면 빈 문자열. */
export function readCsrfToken(): string {
  for (const part of document.cookie.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === CSRF_COOKIE_NAME) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return '';
}

/**
 * 서버 API 호출. GET이 아닌 요청에는 csrf_token 쿠키 값을 X-CSRF-Token 헤더로 자동으로 붙인다(이중 제출).
 * 2xx 외에는 ApiRequestError(상태, 코드, 한국어 메시지)를 던진다. 204는 undefined.
 * 이메일·토큰·쿠키 값은 어디에도 기록하지 않는다.
 */
export async function api<T = undefined>(path: string, init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (method !== 'GET') {
    headers[CSRF_HEADER] = readCsrfToken();
  }
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!response.ok) {
    let error: Partial<ApiError> = {};
    try {
      error = (await response.json()) as Partial<ApiError>;
    } catch {
      // 본문이 JSON이 아니면 아래 기본 문구를 쓴다.
    }
    throw new ApiRequestError(response.status, error.error ?? 'UNKNOWN', error.message_ko ?? '요청을 처리하지 못했습니다.');
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}
