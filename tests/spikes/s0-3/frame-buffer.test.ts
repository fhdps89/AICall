import { describe, expect, it } from 'vitest';
import { pushDropOldest } from '../../../spikes/s0-3/frame-buffer.js';

describe('spikes/s0-3/frame-buffer pushDropOldest', () => {
  it('appends without dropping while below the limit', () => {
    const buf = [1, 2];
    expect(pushDropOldest(buf, 3, 3)).toBe(0);
    expect(buf).toEqual([1, 2, 3]);
  });

  it('drops the oldest frame when full and keeps the newest', () => {
    const buf = [1, 2, 3];
    expect(pushDropOldest(buf, 4, 3)).toBe(1);
    expect(buf).toEqual([2, 3, 4]);
  });

  it('counts every drop across a long gap and keeps the last maxFrames frames', () => {
    const buf: number[] = [];
    let dropped = 0;
    for (let i = 1; i <= 10; i += 1) dropped += pushDropOldest(buf, i, 4);
    expect(dropped).toBe(6);
    expect(buf).toEqual([7, 8, 9, 10]);
  });

  it('shrinks an over-full buffer down to the limit', () => {
    const buf = [1, 2, 3, 4, 5];
    expect(pushDropOldest(buf, 6, 3)).toBe(3);
    expect(buf).toEqual([4, 5, 6]);
  });

  it('drops the new frame itself when the limit is zero', () => {
    const buf: number[] = [];
    expect(pushDropOldest(buf, 1, 0)).toBe(1);
    expect(buf).toEqual([]);
  });
});
