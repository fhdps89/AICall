import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/mock/fixedClock.js';
import { kstAt, kstDate } from '../../../server/lib/kstDate.js';

function kstOf(iso: string): string {
  return kstDate(new FixedClock(iso).now());
}

describe('server/lib/kstDate', () => {
  it('maps KST wall-time boundaries to the correct KST date', () => {
    // KST 03:59 / 04:00 / 06:59 / 07:00 / 07:15 은 UTC로는 전날 18:59 ~ 22:15
    expect(kstOf('2026-12-02T18:59:00Z')).toBe('2026-12-03'); // 03:59
    expect(kstOf('2026-12-02T19:00:00Z')).toBe('2026-12-03'); // 04:00
    expect(kstOf('2026-12-02T21:59:00Z')).toBe('2026-12-03'); // 06:59
    expect(kstOf('2026-12-02T22:00:00Z')).toBe('2026-12-03'); // 07:00
    expect(kstOf('2026-12-02T22:15:00Z')).toBe('2026-12-03'); // 07:15
    expect(kstOf('2026-12-03T14:59:00Z')).toBe('2026-12-03'); // 23:59
    expect(kstOf('2026-12-03T15:00:00Z')).toBe('2026-12-04'); // 다음 날 00:00
  });

  it('switches date exactly at KST midnight even though the UTC date differs', () => {
    expect(kstOf('2026-12-03T14:59:59Z')).toBe('2026-12-03');
    expect(kstOf('2026-12-03T14:59:59.999Z')).toBe('2026-12-03');
    expect(kstOf('2026-12-03T15:00:00Z')).toBe('2026-12-04');
    // UTC 날짜는 12-03인데 KST는 이미 12-04
    expect(new Date('2026-12-03T20:00:00Z').getUTCDate()).toBe(3);
    expect(kstOf('2026-12-03T20:00:00Z')).toBe('2026-12-04');
    // UTC 00:00 = KST 09:00 은 같은 날짜
    expect(kstOf('2026-12-03T00:00:00Z')).toBe('2026-12-03');
  });

  it('follows a FixedClock as it advances across the boundary', () => {
    const clock = new FixedClock('2026-12-03T14:59:00Z');
    expect(kstDate(clock.now())).toBe('2026-12-03');
    clock.advanceBy(60_000);
    expect(kstDate(clock.now())).toBe('2026-12-04');
  });

  it('rolls over month, year and leap-year boundaries', () => {
    expect(kstOf('2026-12-31T15:00:00Z')).toBe('2027-01-01');
    expect(kstOf('2026-12-31T14:59:59Z')).toBe('2026-12-31');
    expect(kstOf('2028-02-28T15:00:00Z')).toBe('2028-02-29'); // 윤년
    expect(kstOf('2028-02-29T15:00:00Z')).toBe('2028-03-01');
    expect(kstOf('2027-02-28T15:00:00Z')).toBe('2027-03-01'); // 평년
  });

  it('throws for an invalid Date', () => {
    expect(() => kstDate(new Date(Number.NaN))).toThrow(RangeError);
  });

  it('kstAt returns the UTC instant of a KST wall time', () => {
    expect(kstAt('2026-12-03', '04:00').toISOString()).toBe('2026-12-02T19:00:00.000Z');
    expect(kstAt('2026-12-03', '07:00').toISOString()).toBe('2026-12-02T22:00:00.000Z');
    expect(kstAt('2026-12-03', '00:00').toISOString()).toBe('2026-12-02T15:00:00.000Z');
    expect(kstAt('2026-12-03', '23:59').toISOString()).toBe('2026-12-03T14:59:00.000Z');
    expect(kstAt('2027-01-01', '00:00').toISOString()).toBe('2026-12-31T15:00:00.000Z');
  });

  it('kstAt and kstDate round-trip', () => {
    for (const date of ['2026-12-03', '2027-01-01', '2028-02-29']) {
      for (const hhmm of ['00:00', '03:59', '04:00', '06:59', '07:00', '07:15', '23:59']) {
        expect(kstDate(kstAt(date, hhmm))).toBe(date);
      }
    }
    expect(kstDate(new Date(kstAt('2026-12-03', '23:59').getTime() + 60_000))).toBe('2026-12-04');
  });

  it('kstAt rejects invalid formats and out-of-range values', () => {
    expect(() => kstAt('2026-12-3', '04:00')).toThrow(RangeError);
    expect(() => kstAt('20261203', '04:00')).toThrow(RangeError);
    expect(() => kstAt('2026-12-03T00:00', '04:00')).toThrow(RangeError);
    expect(() => kstAt('2026-12-03', '4:00')).toThrow(RangeError);
    expect(() => kstAt('2026-12-03', '0400')).toThrow(RangeError);
    expect(() => kstAt('2026-12-03', '24:00')).toThrow(RangeError);
    expect(() => kstAt('2026-12-03', '12:60')).toThrow(RangeError);
    expect(() => kstAt('2026-13-01', '04:00')).toThrow(RangeError);
    expect(() => kstAt('2026-00-10', '04:00')).toThrow(RangeError);
    expect(() => kstAt('2026-02-30', '04:00')).toThrow(RangeError);
    expect(() => kstAt('2027-02-29', '04:00')).toThrow(RangeError);
    expect(() => kstAt('2026-12-00', '04:00')).toThrow(RangeError);
    expect(() => kstAt('', '')).toThrow(RangeError);
  });
});
