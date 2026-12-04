// 마이크 권한 8초 안내(S5-2, §6.3 「마이크 안내 8s」). 설계서 §9: 11/27 최대 이탈 지점이 마이크 확인(14초 이상)이었다.
// 권한 요청(getUserMedia)이 8초 안에 끝나지 않으면(허용도 거부도 안 됨) 바로 안내를 띄운다. 7.9초까지는 안내가 없다.
// 브라우저 쪽 타이머다(서버 타이머 금지 규칙은 서버 코드에만 해당). 시험은 타이머를 주입한다.

/** 안내까지 기다리는 시간(ms). 이 시각 정각에 안내한다. */
export const MIC_PERMISSION_NOTICE_MS = 8_000;

export const MIC_PERMISSION_NOTICE_KO =
  '마이크 권한을 기다리고 있어요. 주소창 옆 자물쇠(또는 마이크) 아이콘에서 마이크를 「허용」으로 바꿔 주세요. 아이폰은 설정 > Safari > 마이크에서 허용할 수 있어요.';

export const MIC_PERMISSION_DENIED_KO = '마이크를 쓸 수 없어요. 브라우저의 마이크 권한을 확인해 주세요.';

export interface MicTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const browserTimers: MicTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export interface MicPermissionOptions {
  /** 8초 안에 끝나지 않으면 한 번 부른다. */
  onSlow: () => void;
  /** 요청이 끝나면(허용·거부 모두) 부른다. 안내를 내릴 때 쓴다. */
  onSettled?: () => void;
  timeoutMs?: number;
  timers?: MicTimers;
  /** 통화를 접거나 화면을 떠나면 끊는다. 끊은 뒤에는 `onSlow`·`onSettled`를 부르지 않고 타이머를 지운다(권한 창 자체는 브라우저가 닫는다). */
  signal?: AbortSignal;
}

/**
 * `request`(보통 `navigator.mediaDevices.getUserMedia`)를 부르고, `timeoutMs` 안에 끝나지 않으면 `onSlow`를 부른다.
 * 결과·오류는 그대로 돌려준다(거부 처리·받은 스트림 정리는 부르는 쪽). 끝나거나 `signal`로 끊으면 타이머를 지운다.
 */
export function requestMicWithNotice<T>(request: () => Promise<T>, options: MicPermissionOptions): Promise<T> {
  const timers = options.timers ?? browserTimers;
  const { signal } = options;
  let done = false;
  const quiet = (): boolean => done || signal?.aborted === true;
  const handle = timers.setTimeout(() => {
    if (!quiet()) options.onSlow();
  }, options.timeoutMs ?? MIC_PERMISSION_NOTICE_MS);
  const onAbort = (): void => {
    timers.clearTimeout(handle);
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }
  const finish = (): void => {
    const wasQuiet = quiet();
    done = true;
    timers.clearTimeout(handle);
    signal?.removeEventListener('abort', onAbort);
    if (!wasQuiet) options.onSettled?.();
  };
  let pending: Promise<T>;
  try {
    pending = request();
  } catch (error) {
    pending = Promise.reject(error instanceof Error ? error : new Error('mic_request_failed'));
  }
  return pending.then(
    (value) => {
      finish();
      return value;
    },
    (error: unknown) => {
      finish();
      throw error;
    },
  );
}
