/** `/internal/*` 비밀 실패가 이 횟수를 넘으면(분당) `INTERNAL_AUTH_FAILED` 경보. */
export const INTERNAL_AUTH_FAILURE_LIMIT = 10;
export const INTERNAL_AUTH_FAILURE_WINDOW_MS = 60_000;
const MAX_TRACKED = 1_000;

/**
 * 최근 1분 슬라이딩 창의 비밀 실패 횟수. 프로세스 메모리에만 두고(타이머 없음), 기록할 때 오래된 항목을 버린다.
 * 요청이 폭주해도 `MAX_TRACKED`개를 넘기지 않아 메모리가 커지지 않는다.
 */
export class InternalAuthFailureTracker {
  private times: number[] = [];

  /** 실패 한 건을 기록하고 창 안의 실패 수(방금 건 포함)를 돌려준다. */
  record(nowMs: number): number {
    const cutoff = nowMs - INTERNAL_AUTH_FAILURE_WINDOW_MS;
    this.times = this.times.filter((time) => time > cutoff);
    this.times.push(nowMs);
    if (this.times.length > MAX_TRACKED) {
      this.times.splice(0, this.times.length - MAX_TRACKED);
    }
    return this.times.length;
  }
}
