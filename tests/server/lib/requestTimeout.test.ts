import { describe, expect, it } from 'vitest';
import { REQUEST_WAIT_DEADLINE_MS, requestWait } from '../../../server/lib/requestTimeout.js';

describe('server/lib/requestTimeout', () => {
  it('caps single wait duration at REQUEST_WAIT_DEADLINE_MS (3000ms) and passes capped value to sleepImpl', async () => {
    const calls: number[] = [];
    const impl = async (ms: number): Promise<void> => {
      calls.push(ms);
    };

    expect(REQUEST_WAIT_DEADLINE_MS).toBe(3_000);
    expect(await requestWait(250, impl)).toBe(250);
    expect(await requestWait(5_000, impl)).toBe(3_000);
    expect(calls).toEqual([250, 3_000]);
  });

  it('returns 0 without invoking sleepImpl for non-positive or non-finite values', async () => {
    const calls: number[] = [];
    const impl = async (ms: number): Promise<void> => {
      calls.push(ms);
    };

    expect(await requestWait(0, impl)).toBe(0);
    expect(await requestWait(-100, impl)).toBe(0);
    expect(await requestWait(Number.NaN, impl)).toBe(0);
    expect(await requestWait(Number.POSITIVE_INFINITY, impl)).toBe(0);
    expect(calls).toEqual([]);
  });
});
