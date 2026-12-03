/**
 * Deterministic time source interface (§3.4 Clock).
 */
export interface Clock {
  now(): Date;
}

/**
 * Production clock backed by system wall time.
 */
export class SystemClock implements Clock {
  now(): Date {
    // Clock 구현 자체라 허용 예외 (도메인·모듈 코드는 주입된 Clock.now()만 사용)
    return new Date();
  }
}

/**
 * Deterministic clock for unit and integration tests.
 */
export class FixedClock implements Clock {
  private currentMs: number;

  constructor(initial: Date | number | string) {
    this.currentMs = typeof initial === 'number' ? initial : new Date(initial).getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  advanceBy(ms: number): void {
    this.currentMs += ms;
  }

  set(next: Date | number | string): void {
    this.currentMs = typeof next === 'number' ? next : new Date(next).getTime();
  }
}
