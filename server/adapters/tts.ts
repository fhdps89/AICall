// §3.4 Tts 인터페이스(S4-1). 비실시간 강의 TTS 전용이다. 스타일·화자 지시는 `speechMetadata`로만 넘기고 `text`에는 읽을 말만 둔다.
export interface TtsSegmentRequest {
  text: string;
  speechMetadata: Record<string, string>;
}

export interface TtsResult {
  /** 24kHz 16-bit 모노 PCM(little-endian). */
  pcm24k: Uint8Array;
  duration_sec: number;
  tier_used: 'flex' | 'standard';
  cost_usd: number;
}

export interface Tts {
  synthesize(req: TtsSegmentRequest, opts: { flexTimeoutMs: number; segmentTimeoutMs: number }): Promise<TtsResult>;
}

export const TTS_SAMPLE_RATE_HZ = 24_000;

/**
 * TTS 오류 분류. `STEP_TIMEOUT`(SDK `AbortError`·조각 타임아웃)과 `RATE_LIMITED`(429)는 일시 실패다:
 * 쿨다운만 걸고 단계 시도 횟수·성공분 상한에 넣지 않는다. 나머지는 단계 실패다.
 * 메시지에는 오류 종류만 싣는다(대본·키·URL 금지).
 */
export type TtsErrorCode = 'STEP_TIMEOUT' | 'RATE_LIMITED' | 'NO_AUDIO' | 'TTS_FAILED';

export class TtsError extends Error {
  constructor(
    readonly code: TtsErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'TtsError';
  }

  get transient(): boolean {
    return this.code === 'STEP_TIMEOUT' || this.code === 'RATE_LIMITED';
  }
}

/** 한 등급으로 한 번 부르는 함수. `signal`이 끊기면 거부해야 한다(거부하지 않아도 아래 헬퍼가 기다리지 않는다). */
export type TtsTierCall = (tier: 'flex' | 'standard', signal: AbortSignal) => Promise<Omit<TtsResult, 'tier_used'>>;

export interface FlexFallbackOptions {
  flexTimeoutMs: number;
  segmentTimeoutMs: number;
  /** ms 뒤 끊기는 신호. 기본 `AbortSignal.timeout`. 시험이 손으로 끊는 신호를 넣는다. */
  signalAfter?: (ms: number) => AbortSignal;
  /** Flex를 건너뛸 때 false(기본 true). */
  flex?: boolean;
}

function isAbortLike(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function httpStatusOf(error: unknown): number | null {
  const value = error as { status?: unknown; code?: unknown } | null;
  if (typeof value?.status === 'number') return value.status;
  if (typeof value?.code === 'number') return value.code;
  return null;
}

/** SDK 오류를 분류한다. 이미 분류된 TtsError는 그대로. */
export function classifyTtsError(error: unknown): TtsError {
  if (error instanceof TtsError) return error;
  if (isAbortLike(error)) return new TtsError('STEP_TIMEOUT');
  if (httpStatusOf(error) === 429) return new TtsError('RATE_LIMITED');
  return new TtsError('TTS_FAILED', `tts request failed: ${error instanceof Error ? error.name : 'unknown'}`);
}

/** `promise`가 끝나거나 `signal`이 끊길 때까지 기다린다. 끊기면 `AbortError`로 거부한다(SDK가 신호를 무시해도 멈춘다). */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * 레버 5: Flex 등급을 `flexTimeoutMs`(20초) 안에서 한 번만 시도하고, 시간이 넘거나 실패하면 같은 조각을 일반 등급으로 즉시 다시 부른다.
 * 조각 전체(Flex 시도 포함)는 `segmentTimeoutMs`(90초)를 넘지 않는다. 넘으면 `STEP_TIMEOUT`.
 */
export async function synthesizeWithFlexFallback(call: TtsTierCall, options: FlexFallbackOptions): Promise<TtsResult> {
  const signalAfter = options.signalAfter ?? ((ms: number) => AbortSignal.timeout(ms));
  const segmentSignal = signalAfter(options.segmentTimeoutMs);
  if (options.flex !== false) {
    const flexSignal = AbortSignal.any([segmentSignal, signalAfter(options.flexTimeoutMs)]);
    try {
      const result = await raceAbort(call('flex', flexSignal), flexSignal);
      return { ...result, tier_used: 'flex' };
    } catch (error) {
      if (segmentSignal.aborted) throw new TtsError('STEP_TIMEOUT');
      // Flex 지연·실패는 일반 등급으로 바로 넘긴다(오류는 버린다).
      void error;
    }
  }
  try {
    const result = await raceAbort(call('standard', segmentSignal), segmentSignal);
    return { ...result, tier_used: 'standard' };
  } catch (error) {
    throw classifyTtsError(error);
  }
}

/** PCM 바이트 수 → 초(24kHz 16-bit 모노). */
export function pcm24kDurationSec(byteLength: number): number {
  return Math.floor(byteLength / 2) / TTS_SAMPLE_RATE_HZ;
}
