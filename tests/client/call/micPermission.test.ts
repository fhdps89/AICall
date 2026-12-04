import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  MIC_PERMISSION_NOTICE_MS,
  requestMicWithNotice,
  type MicTimers,
} from '../../../client/src/call/micPermission.js';
import {
  CALL_BUTTON_CHECKING_LABEL,
  CALL_BUTTON_LABEL,
  callButtonState,
  prewarmCall,
  type PrepareState,
} from '../../../client/src/call/prewarm.js';

/** client/src/lib/api.ts의 ApiRequestError와 같은 모양(그 파일은 DOM이 필요해 여기서 가져오지 않는다). */
class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly messageKo: string,
  ) {
    super(code);
  }
}

/** 권한 창이 열린 채 답이 없는 요청. 시험이 resolve/reject를 직접 부른다. */
function pendingRequest<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { request: () => promise, resolve, reject };
}

describe('acceptance 3: mic permission notice after 8 seconds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('the notice threshold is 8000 ms (§6.3)', () => {
    expect(MIC_PERMISSION_NOTICE_MS).toBe(8_000);
  });

  test('no notice at 7.9 s, notice exactly at 8 s, and only once', async () => {
    const pending = pendingRequest<string>();
    const onSlow = vi.fn();
    void requestMicWithNotice(pending.request, { onSlow });
    await vi.advanceTimersByTimeAsync(7_900);
    expect(onSlow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(99);
    expect(onSlow).not.toHaveBeenCalled(); // 7.999초
    await vi.advanceTimersByTimeAsync(1);
    expect(onSlow).toHaveBeenCalledTimes(1); // 8.000초
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSlow).toHaveBeenCalledTimes(1);
  });

  test('granted at 7.9 s: no notice ever, the stream is returned and the timer is cleared', async () => {
    const pending = pendingRequest<string>();
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    const result = requestMicWithNotice(pending.request, { onSlow, onSettled });
    await vi.advanceTimersByTimeAsync(7_900);
    pending.resolve('stream');
    await expect(result).resolves.toBe('stream');
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onSlow).not.toHaveBeenCalled();
  });

  test('granted after the notice (at 12 s): the stream is still returned and onSettled lets the screen hide the notice', async () => {
    const pending = pendingRequest<string>();
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    const result = requestMicWithNotice(pending.request, { onSlow, onSettled });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(onSlow).toHaveBeenCalledTimes(1);
    expect(onSettled).not.toHaveBeenCalled();
    pending.resolve('stream');
    await expect(result).resolves.toBe('stream');
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  test('denied at 3 s: the error is passed through, the notice never shows', async () => {
    const pending = pendingRequest<string>();
    const onSlow = vi.fn();
    const result = requestMicWithNotice(pending.request, { onSlow });
    const settled = expect(result).rejects.toThrow('NotAllowedError');
    await vi.advanceTimersByTimeAsync(3_000);
    pending.reject(new Error('NotAllowedError'));
    await settled;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onSlow).not.toHaveBeenCalled();
  });

  test('a request that throws synchronously (no mediaDevices) rejects and leaves no timer behind', async () => {
    const onSlow = vi.fn();
    await expect(
      requestMicWithNotice(() => {
        throw new Error('no mediaDevices');
      }, { onSlow }),
    ).rejects.toThrow('no mediaDevices');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('aborted at 7.9 s (call request failed or the screen was left): no late notice and no onSettled, timer cleared', async () => {
    const pending = pendingRequest<string>();
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    const abort = new AbortController();
    const result = requestMicWithNotice(pending.request, { onSlow, onSettled, signal: abort.signal });
    await vi.advanceTimersByTimeAsync(7_900);
    abort.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSlow).not.toHaveBeenCalled();
    // 늦게 허용돼도 스트림은 돌려준다(부르는 쪽이 트랙을 닫는다). 안내를 다시 건드리지 않는다.
    pending.resolve('late-stream');
    await expect(result).resolves.toBe('late-stream');
    expect(onSettled).not.toHaveBeenCalled();
  });

  test('aborted after the notice: the notice already shown is not re-triggered and onSettled is not called on a late answer', async () => {
    const pending = pendingRequest<string>();
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    const abort = new AbortController();
    const result = requestMicWithNotice(pending.request, { onSlow, onSettled, signal: abort.signal });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(onSlow).toHaveBeenCalledTimes(1);
    abort.abort();
    pending.reject(new Error('NotAllowedError'));
    await expect(result).rejects.toThrow('NotAllowedError');
    expect(onSettled).not.toHaveBeenCalled();
    expect(onSlow).toHaveBeenCalledTimes(1);
  });

  test('an already-aborted signal never starts the notice timer', async () => {
    const abort = new AbortController();
    abort.abort();
    const onSlow = vi.fn();
    void requestMicWithNotice(() => new Promise<never>(() => undefined), { onSlow, signal: abort.signal });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onSlow).not.toHaveBeenCalled();
  });

  test('injected timers are used with the 8 s value', () => {
    const calls: number[] = [];
    const timers: MicTimers = {
      setTimeout: (_callback, ms) => {
        calls.push(ms);
        return 1;
      },
      clearTimeout: () => undefined,
    };
    void requestMicWithNotice(() => new Promise<never>(() => undefined), { onSlow: () => undefined, timers });
    expect(calls).toEqual([8_000]);
  });
});

describe('acceptance 4: the home call button is disabled until the server has confirmed', () => {
  const ok: PrepareState = { kind: 'ok', response: { instruction_tokens: 900, cache_key: 'a'.repeat(64) } };

  test('home still loading (session not yet checked): disabled', () => {
    expect(callButtonState({ home: 'pending', consentRequired: false, prepare: { kind: 'idle' } })).toEqual({
      disabled: true,
      label: CALL_BUTTON_CHECKING_LABEL,
      note: null,
    });
    // prepare 결과가 먼저 와 있어도 홈 확인 전이면 막는다.
    expect(callButtonState({ home: 'pending', consentRequired: false, prepare: ok }).disabled).toBe(true);
  });

  test('home failed: disabled', () => {
    expect(callButtonState({ home: 'error', consentRequired: false, prepare: ok }).disabled).toBe(true);
  });

  test('home ok but prepare not started or in flight: disabled with the checking label', () => {
    for (const prepare of [{ kind: 'idle' }, { kind: 'pending' }, { kind: 'unauthorized' }] as PrepareState[]) {
      expect(callButtonState({ home: 'ok', consentRequired: false, prepare })).toEqual({ disabled: true, label: CALL_BUTTON_CHECKING_LABEL, note: null });
    }
  });

  test('home ok and prepare ok: enabled', () => {
    expect(callButtonState({ home: 'ok', consentRequired: false, prepare: ok })).toEqual({ disabled: false, label: CALL_BUTTON_LABEL, note: null });
  });

  test('consent missing: disabled even when everything else is ready', () => {
    expect(callButtonState({ home: 'ok', consentRequired: true, prepare: ok }).disabled).toBe(true);
  });

  test('prepare 429 (daily cap): disabled with the server message', () => {
    const view = callButtonState({ home: 'ok', consentRequired: false, prepare: { kind: 'blocked', status: 429, messageKo: '오늘 통화 시작 횟수를 다 썼어요.' } });
    expect(view).toEqual({ disabled: true, label: CALL_BUTTON_LABEL, note: '오늘 통화 시작 횟수를 다 썼어요.' });
  });

  test('prepare failed for another reason (network/5xx): the server already confirmed the session, so the button opens and the call builds its own instruction', () => {
    expect(callButtonState({ home: 'ok', consentRequired: false, prepare: { kind: 'failed' } }).disabled).toBe(false);
  });

  test('prewarmCall maps API-09 results: 200 ok, 401 unauthorized, 403/429 blocked, other errors failed', async () => {
    const response = { instruction_tokens: 900, cache_key: 'b'.repeat(64) };
    expect(await prewarmCall(() => Promise.resolve(response))).toEqual({ kind: 'ok', response });
    expect(await prewarmCall(() => Promise.reject(new ApiRequestError(401, 'UNAUTHENTICATED', '로그인')))).toEqual({ kind: 'unauthorized' });
    expect(await prewarmCall(() => Promise.reject(new ApiRequestError(403, 'CONSENT_REQUIRED', '동의 필요')))).toEqual({
      kind: 'blocked',
      status: 403,
      messageKo: '동의 필요',
    });
    expect(await prewarmCall(() => Promise.reject(new ApiRequestError(429, 'CAP_CALL_STARTS', '상한')))).toEqual({ kind: 'blocked', status: 429, messageKo: '상한' });
    expect(await prewarmCall(() => Promise.reject(new ApiRequestError(503, 'MAINTENANCE', '점검')))).toEqual({ kind: 'failed' });
    expect(await prewarmCall(() => Promise.reject(new TypeError('Failed to fetch')))).toEqual({ kind: 'failed' });
  });
});
