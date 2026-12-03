import { setTimeout as delay } from 'node:timers/promises';

// 정본 Part1 §1.4(121·133·239줄): 요청 안 짧은 백오프 대기 전용 공용 유틸 (요청 전체 3초 마감)
export const REQUEST_WAIT_DEADLINE_MS = 3_000;

/**
 * Bounded async wait for short in-request backoff retries only.
 * Caps any single wait at REQUEST_WAIT_DEADLINE_MS (3000ms).
 */
export async function requestWait(
  ms: number,
  sleepImpl: (cappedMs: number) => Promise<void> = (cappedMs) => delay(cappedMs),
): Promise<number> {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 0;
  }
  const cappedMs = Math.min(ms, REQUEST_WAIT_DEADLINE_MS);
  await sleepImpl(cappedMs);
  return cappedMs;
}
