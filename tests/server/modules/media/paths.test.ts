import { describe, expect, it } from 'vitest';
import {
  computeExpiresAt,
  expiryLowerBound,
  lectureDrivePath,
  lectureFileName,
  parseMediaFileName,
  recordingDrivePath,
  recordingFileName,
} from '../../../../server/modules/media/paths.js';

describe('media paths (flat, no date folders)', () => {
  it('builds lecture and recording paths', () => {
    expect(lectureDrivePath('u1', '2026-12-03', 2)).toBe('원콜V2/lectures/u1/2026-12-03_v2.mp3');
    expect(recordingDrivePath('u1', '2026-12-03', '01HZZZZZZZZZZZZZZZZZZZZZZZ')).toBe('원콜V2/recordings/u1/2026-12-03_01HZZZZZZZZZZZZZZZZZZZZZZZ.mp3');
    expect(lectureFileName('2026-12-03', 1)).toBe('2026-12-03_v1.mp3');
    expect(recordingFileName('2026-12-03', 'abc')).toBe('2026-12-03_abc.mp3');
  });

  it('rejects unsafe uid, call_id, dates and versions', () => {
    for (const uid of ['', 'a/b', '../x', "o'brien", 'a b', 'x'.repeat(129)]) {
      expect(() => lectureDrivePath(uid, '2026-12-03', 1), uid).toThrow(RangeError);
    }
    expect(() => recordingFileName('2026-12-03', 'a/b')).toThrow(RangeError);
    expect(() => lectureFileName('2026-02-30', 1)).toThrow(RangeError);
    expect(() => lectureFileName('2026-12-03', 0)).toThrow(RangeError);
  });

  it('parses file names back and rejects other shapes', () => {
    expect(parseMediaFileName('lecture', '2026-12-03_v3.mp3')).toEqual({ date: '2026-12-03', ref: 'v3' });
    expect(parseMediaFileName('recording', '2026-12-03_CALL1.mp3')).toEqual({ date: '2026-12-03', ref: 'CALL1' });
    expect(parseMediaFileName('lecture', '2026-12-03_CALL1.mp3')).toBeNull();
    expect(parseMediaFileName('lecture', '2026-02-30_v1.mp3')).toBeNull();
    expect(parseMediaFileName('recording', 'notes.txt')).toBeNull();
  });
});

describe('expiry rule: created on day D, expires D+14 04:00 KST', () => {
  it('uses the KST date of the creation time', () => {
    // 2026-12-03 04:30 KST = 2026-12-02T19:30Z -> 2026-12-17 04:00 KST = 2026-12-16T19:00Z
    expect(computeExpiresAt(new Date('2026-12-02T19:30:00.000Z')).toISOString()).toBe('2026-12-16T19:00:00.000Z');
    // 00:10 KST and 23:59 KST of the same KST day give the same expiry
    expect(computeExpiresAt(new Date('2026-12-02T15:10:00.000Z')).toISOString()).toBe('2026-12-16T19:00:00.000Z');
    expect(computeExpiresAt(new Date('2026-12-03T14:59:00.000Z')).toISOString()).toBe('2026-12-16T19:00:00.000Z');
    // next KST day shifts by one day
    expect(computeExpiresAt(new Date('2026-12-03T15:00:00.000Z')).toISOString()).toBe('2026-12-17T19:00:00.000Z');
  });

  it('lower bound from a file-name date matches the rule', () => {
    expect(expiryLowerBound('2026-12-03').toISOString()).toBe('2026-12-16T19:00:00.000Z');
  });
});
