import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import { raiseOpsAlert, sanitizeOpsAlertDetail, UnknownOpsAlertCodeError } from '../../../server/internal/opsAlerts.js';
import { InMemoryDb } from '../../../server/lib/inMemoryDb.js';
import {
  isOpsAlertKey,
  isPushSubKey,
  isUsageDailyKey,
  lectureDocKey,
  lectureJobKey,
  opsAlertKey,
  pushSubKey,
  usageDailyKey,
} from '../../../server/lib/keys.js';
import { isUlid, newUlid } from '../../../server/lib/ulid.js';
import { OPS_ALERT_CODES, type OpsAlertCode } from '../../../shared/types/common.js';

describe('document keys', () => {
  it('builds usage_daily keys as uid_date', () => {
    expect(usageDailyKey('u1', '2026-12-03')).toBe('u1_2026-12-03');
    expect(isUsageDailyKey('u1_2026-12-03')).toBe(true);
    expect(isUsageDailyKey('u1_2026-12-3')).toBe(false);
    expect(() => usageDailyKey('u1', '2026-02-30')).toThrow(RangeError);
    expect(() => usageDailyKey('a/b', '2026-12-03')).toThrow(RangeError);
    expect(() => usageDailyKey('', '2026-12-03')).toThrow(RangeError);
  });

  it('builds ops_alerts keys, with TEST_ for test accounts', () => {
    expect(opsAlertKey('2026-12-03', 'QUOTA_90', 'real')).toBe('2026-12-03_QUOTA_90');
    expect(opsAlertKey('2026-12-03', 'QUOTA_90', 'test')).toBe('2026-12-03_TEST_QUOTA_90');
    for (const code of OPS_ALERT_CODES) {
      expect(isOpsAlertKey(opsAlertKey('2026-12-03', code, 'real')), code).toBe(true);
      expect(isOpsAlertKey(opsAlertKey('2026-12-03', code, 'test')), code).toBe(true);
    }
    expect(isOpsAlertKey('2026-12-03_NOT_A_CODE')).toBe(false);
    expect(() => opsAlertKey('2026-12-03', 'NOPE' as OpsAlertCode, 'real')).toThrow(RangeError);
  });

  it('hashes push endpoints with sha256 hex', () => {
    const endpoint = 'https://push.example.test/send/abc';
    expect(pushSubKey(endpoint)).toBe(createHash('sha256').update(endpoint).digest('hex'));
    expect(pushSubKey(endpoint)).toHaveLength(64);
    expect(isPushSubKey(pushSubKey(endpoint))).toBe(true);
    expect(isPushSubKey('ABC')).toBe(false);
    expect(() => pushSubKey('')).toThrow(RangeError);
  });

  it('builds lecture job keys as uid_date and lecture doc keys as the KstDate itself', () => {
    expect(lectureJobKey('u1', '2026-12-03')).toBe('u1_2026-12-03');
    expect(lectureDocKey('2026-12-03')).toBe('2026-12-03');
    expect(() => lectureDocKey('2026-12-3')).toThrow(RangeError);
  });
});

describe('ULID', () => {
  it('is 26 Crockford Base32 characters', () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const id = newUlid(clock);
    expect(id).toHaveLength(26);
    expect(isUlid(id)).toBe(true);
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('encodes the clock time in the first 10 characters (known vector)', () => {
    // 2026-12-03T00:00:00.000Z = 1796256000000 ms. 앞 10자는 시각만으로 정해진다(독립 계산한 값).
    const a = newUlid(new FixedClock('2026-12-03T00:00:00.000Z'));
    const b = newUlid(new FixedClock(1796256000000 + 1));
    expect(a.slice(0, 10)).toBe('01M8WK6T00');
    expect(b.slice(0, 10)).toBe('01M8WK6T01');
    // 시각 0은 접두가 전부 0
    expect(newUlid(new FixedClock(0)).slice(0, 10)).toBe('0000000000');
    // 2^48 - 1 ms는 접두가 7ZZZZZZZZZ
    expect(newUlid(new FixedClock(2 ** 48 - 1)).slice(0, 10)).toBe('7ZZZZZZZZZ');
  });

  it('is time-ordered across milliseconds', () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      ids.push(newUlid(clock));
      clock.advanceBy(1 + i);
    }
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is strictly increasing within the same millisecond', () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const ids = Array.from({ length: 200 }, () => newUlid(clock));
    for (let i = 1; i < ids.length; i += 1) {
      expect((ids[i] as string) > (ids[i - 1] as string), `${i}`).toBe(true);
    }
    expect(new Set(ids.map((id) => id.slice(0, 10))).size).toBe(1);
  });

  it('rejects clock times outside the 48-bit range', () => {
    expect(() => newUlid(new FixedClock(-1))).toThrow(RangeError);
    expect(() => newUlid(new FixedClock(2 ** 48))).toThrow(RangeError);
    expect(() => newUlid(new FixedClock(Number.NaN))).toThrow(RangeError);
  });

  it('isUlid rejects non-ULID values', () => {
    for (const bad of [undefined, null, 42, '', 'short', 'ILOU0000000000000000000000', '01ARZ3NDEKTSV4RRFFQ69G5FA']) {
      expect(isUlid(bad)).toBe(false);
    }
  });
});

describe('raiseOpsAlert', () => {
  const clock = new FixedClock('2026-12-03T01:00:00.000Z'); // KST 10:00 같은 날

  it('creates ops_alerts/{date}_{code} and a second call the same day keeps one document', async () => {
    const db = new InMemoryDb();
    const first = await raiseOpsAlert(db, clock, 'QUOTA_90', 'real', 'usage 90 percent');
    clock.advanceBy(60_000);
    const second = await raiseOpsAlert(db, clock, 'QUOTA_90', 'real', 'a different detail');
    expect(first).toEqual({ key: '2026-12-03_QUOTA_90', created: true });
    expect(second).toEqual({ key: '2026-12-03_QUOTA_90', created: false });
    expect(db.count('ops_alerts')).toBe(1);
    expect(db.writes).toHaveLength(1);
    expect(db.peek('ops_alerts/2026-12-03_QUOTA_90')?.detail).toBe('usage 90 percent');
  });

  it('keeps test and real alerts apart and separates codes', async () => {
    const db = new InMemoryDb();
    await raiseOpsAlert(db, clock, 'COST_CAP', 'real', 'x');
    await raiseOpsAlert(db, clock, 'COST_CAP', 'test', 'x');
    await raiseOpsAlert(db, clock, 'STT_FAILED', 'real', 'x');
    expect(db.paths()).toEqual([
      'ops_alerts/2026-12-03_COST_CAP',
      'ops_alerts/2026-12-03_STT_FAILED',
      'ops_alerts/2026-12-03_TEST_COST_CAP',
    ]);
    expect(db.peek('ops_alerts/2026-12-03_TEST_COST_CAP')?.account_kind).toBe('test');
  });

  it('uses the KST date, not the UTC date', async () => {
    const db = new InMemoryDb();
    await raiseOpsAlert(db, new FixedClock('2026-12-03T15:30:00.000Z'), 'LECTURE_FAILED', 'real', 'x'); // KST 12-04 00:30
    expect(db.paths()).toEqual(['ops_alerts/2026-12-04_LECTURE_FAILED']);
  });

  it('removes email-like strings from detail and truncates it to 200 characters', async () => {
    const db = new InMemoryDb();
    await raiseOpsAlert(db, clock, 'DELIVERY_MISSED', 'real', 'user kim.test+tag@example.com missed delivery, count=2');
    const stored = db.peek('ops_alerts/2026-12-03_DELIVERY_MISSED');
    expect(stored?.detail).not.toContain('@');
    expect(stored?.detail).not.toContain('kim.test');
    expect(stored?.detail).toBe('user [redacted] missed delivery, count=2');

    await raiseOpsAlert(db, clock, 'STT_FAILED', 'real', 'x'.repeat(500));
    expect((db.peek('ops_alerts/2026-12-03_STT_FAILED')?.detail as string).length).toBe(200);
    expect(sanitizeOpsAlertDetail('line1\nline2\ttab')).toBe('line1 line2 tab');
  });

  it('truncates detail by code points so an emoji at the boundary is kept whole and still validates', async () => {
    const emoji = '\u{1F600}';
    const detail = `${'a'.repeat(199)}${emoji}${'b'.repeat(10)}`;
    const sanitized = sanitizeOpsAlertDetail(detail);
    expect(Array.from(sanitized)).toHaveLength(200);
    expect(sanitized.endsWith(emoji)).toBe(true);
    expect(sanitized).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);

    // 이모지로만 채워도 200자(UTF-16으로는 400 단위)까지 저장되고 스키마를 통과한다.
    const db = new InMemoryDb();
    await raiseOpsAlert(db, clock, 'STT_FAILED', 'real', emoji.repeat(300));
    expect(Array.from(db.peek('ops_alerts/2026-12-03_STT_FAILED')?.detail as string)).toHaveLength(200);
  });

  it('rejects codes outside the closed set of 14 with zero writes', async () => {
    const db = new InMemoryDb();
    await expect(raiseOpsAlert(db, clock, 'NEW_CODE' as OpsAlertCode, 'real', 'x')).rejects.toBeInstanceOf(
      UnknownOpsAlertCodeError,
    );
    expect(db.writes).toHaveLength(0);
  });

  it('never updates or deletes an existing alert', async () => {
    const db = new InMemoryDb();
    for (let i = 0; i < 3; i += 1) {
      await raiseOpsAlert(db, clock, 'INTERNAL_AUTH_FAILED', 'real', `try ${i}`);
    }
    expect(db.writes.map((write) => write.op)).toEqual(['create']);
  });
});
