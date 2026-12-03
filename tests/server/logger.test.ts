import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../server/adapters/mock/fixedClock.js';
import { buildLogLine, log } from '../../server/logger.js';

const FIXED_ISO = '2026-12-03T01:02:03.000Z';
const FIXED_KEYS = ['ts', 'call_id', 'account_kind', 'stage', 'status', 'latency_ms', 'cost_usd'];

const FAKE_TRANSCRIPT = 'FAKE_TRANSCRIPT_BODY_I_WENT_TO_THE_STORE';
const FAKE_EMAIL = 'FAKE_user@example.com';
const FAKE_TOKEN = 'FAKE_TOKEN_VALUE_123';
const FAKE_COOKIE = 'FAKE_COOKIE_VALUE_456';
const FAKE_SECRET = 'FAKE_SECRET_VALUE_789';
const FAKE_INTERNAL = 'FAKE_X_INTERNAL_SECRET_VALUE_000';
const FAKE_UID = 'FAKE_UID_ORIGINAL_VALUE_abc';

function parse(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

function captured(fields: Parameters<typeof log>[0]): string {
  const lines: string[] = [];
  log(fields, { clock: new FixedClock(FIXED_ISO), sink: (line) => lines.push(line) });
  expect(lines).toHaveLength(1);
  return lines[0] as string;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('server/logger', () => {
  it('writes one-line JSON with exactly the 7 fixed fields (call_id variant)', () => {
    const line = captured({
      call_id: 'call_1',
      account_kind: 'test',
      stage: 'live',
      status: 'ok',
      latency_ms: 12,
      cost_usd: 0.5,
    });

    expect(line).not.toContain('\n');
    const parsed = parse(line);
    expect(Object.keys(parsed)).toEqual(FIXED_KEYS);
    expect(parsed).toEqual({
      ts: FIXED_ISO,
      call_id: 'call_1',
      account_kind: 'test',
      stage: 'live',
      status: 'ok',
      latency_ms: 12,
      cost_usd: 0.5,
    });
  });

  it('uses job_id instead of call_id when only job_id is given', () => {
    const parsed = parse(captured({ job_id: 'job_1', stage: 'lecture', status: 'ok' }));
    expect(Object.keys(parsed)).toEqual(['ts', 'job_id', 'account_kind', 'stage', 'status', 'latency_ms', 'cost_usd']);
    expect(parsed.job_id).toBe('job_1');
    expect('call_id' in parsed).toBe(false);
  });

  it('prefers call_id when both ids are given and emits call_id null when neither is', () => {
    const both = parse(captured({ call_id: 'call_1', job_id: 'job_1' }));
    expect(both.call_id).toBe('call_1');
    expect('job_id' in both).toBe(false);

    const neither = parse(captured({}));
    expect(neither.call_id).toBeNull();
    expect('job_id' in neither).toBe(false);
  });

  it('turns missing or undefined fixed fields into null', () => {
    const parsed = parse(
      captured({ call_id: undefined, account_kind: undefined, stage: 'boot', latency_ms: undefined }),
    );
    expect(parsed).toEqual({
      ts: FIXED_ISO,
      call_id: null,
      account_kind: null,
      stage: 'boot',
      status: null,
      latency_ms: null,
      cost_usd: null,
    });
  });

  it('removes forbidden keys nested in objects and arrays', () => {
    const line = captured({
      stage: 'review',
      extra: {
        version: 'v1',
        transcript: FAKE_TRANSCRIPT,
        Email: FAKE_EMAIL,
        nested: {
          access_token: FAKE_TOKEN,
          list: [{ Cookie: FAKE_COOKIE }, { ok: 1, password: 'FAKE_PASSWORD_VALUE' }],
          deeper: { client_secret: FAKE_SECRET, 'X-Internal-Secret': FAKE_INTERNAL, keep: 'visible' },
        },
        headers: { Authorization: 'FAKE_AUTH_VALUE', 'Set-Cookie': FAKE_COOKIE, apiKey: 'FAKE_APIKEY_VALUE', api_key: 'FAKE_API_KEY_VALUE' },
        list: [{ user_text: 'FAKE_TEXT_VALUE', n: 3 }],
      },
    });

    for (const forbidden of [
      FAKE_TRANSCRIPT,
      FAKE_EMAIL,
      FAKE_TOKEN,
      FAKE_COOKIE,
      FAKE_SECRET,
      FAKE_INTERNAL,
      'FAKE_PASSWORD_VALUE',
      'FAKE_AUTH_VALUE',
      'FAKE_APIKEY_VALUE',
      'FAKE_API_KEY_VALUE',
      'FAKE_TEXT_VALUE',
    ]) {
      expect(line).not.toContain(forbidden);
    }
    const parsed = parse(line);
    expect(parsed.version).toBe('v1');
    expect(parsed.nested).toEqual({ list: [{}, { ok: 1 }], deeper: { keep: 'visible' } });
    expect(parsed.headers).toEqual({});
    expect(parsed.list).toEqual([{ n: 3 }]);
  });

  it('redacts email-shaped string values, including inside arrays', () => {
    const line = captured({
      extra: { note: 'contact FAKE_person@example.org please', who: ['FAKE_a@b.co', 'plain'] },
    });
    expect(line).not.toContain('example.org');
    expect(line).not.toContain('FAKE_a@b.co');
    const parsed = parse(line);
    expect(parsed.note).toBe('[redacted]');
    expect(parsed.who).toEqual(['[redacted]', 'plain']);
  });

  it('replaces uid with the first 8 hex chars of its sha256, including nested uid', () => {
    const expected = createHash('sha256').update(FAKE_UID).digest('hex').slice(0, 8);
    const line = captured({ extra: { uid: FAKE_UID, inner: { uid: FAKE_UID } } });
    const parsed = parse(line);
    expect(parsed.uid).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{8}$/);
    expect((parsed.inner as Record<string, unknown>).uid).toBe(expected);
    expect(line).not.toContain(FAKE_UID);
  });

  it('drops hardened forbidden keys regardless of case, dash or space (x-goog-api-key, private_key, ...)', () => {
    const fakeValue = (name: string): string => ['FAKE', name, 'VALUE'].join('_');
    const keys = [
      'x-goog-api-key',
      'X-Goog-Api-Key',
      'private_key',
      'Private Key',
      'x-internal-secret',
      'Authorization',
      'session_id',
      'Utterance',
      'content',
      'request_body',
      'message_text',
      'credentials',
      'Bearer',
      'oauth',
      'key',
      'KEY',
    ];
    const extra: Record<string, unknown> = { keep: 'visible' };
    for (const key of keys) {
      extra[key] = fakeValue(key.replace(/\W/g, ''));
    }
    const line = captured({ extra });

    expect(line).not.toContain('FAKE_');
    expect(parse(line).keep).toBe('visible');
    expect(Object.keys(parse(line)).filter((key) => !FIXED_KEYS.includes(key))).toEqual(['keep']);
  });

  it('keeps message but redacts credential-shaped substrings in values', () => {
    const bearerTail = ['FAKE', 'BEARER', 'abc123'].join('_');
    const queryTail = ['FAKE', 'QUERY', 'tok999'].join('_');
    const googleTail = ['FAKE', 'OAUTH', 'abcdefghijklmnop'].join('_');
    const apiTail = ['FAKE', 'APIKEY', 'abcdefghijklmnop'].join('_');
    const jwtTail = ['FAKE', 'JWT', 'abcdefghijklmnop'].join('_');
    const line = captured({
      extra: {
        message: `upstream said Authorization: ${'Bear' + 'er'} ${bearerTail} and failed`,
        url: `https://example.test/path?a=1&${'to' + 'ken'}=${queryTail}&b=2`,
        url2: `https://example.test/path?${'ke' + 'y'}=${queryTail}`,
        google: `got ${'ya' + '29.'}${googleTail} from google`,
        api: `${'AI' + 'za'}${apiTail}`,
        jwt: `${'ey' + 'J'}${jwtTail}`,
        plain: 'nothing to see',
      },
    });

    for (const forbidden of [bearerTail, queryTail, googleTail, apiTail, jwtTail]) {
      expect(line).not.toContain(forbidden);
    }
    const parsed = parse(line);
    expect(parsed.message).toBe('upstream said Authorization: [redacted] and failed');
    expect(parsed.url).toBe('https://example.test/path?a=1[redacted]&b=2');
    expect(parsed.url2).toBe('https://example.test/path[redacted]');
    expect(parsed.google).toBe('got [redacted] from google');
    expect(parsed.api).toBe('[redacted]');
    expect(parsed.jwt).toBe('[redacted]');
    expect(parsed.plain).toBe('nothing to see');
  });

  it('redacts a credential that would straddle the 500-char cut', () => {
    const tail = ['FAKE', 'STRADDLE', 'abcdefghijklmnop'].join('_');
    const line = captured({ extra: { long: `${'x'.repeat(495)}${'ya' + '29.'}${tail}` } });
    expect(line).not.toContain('ya29');
    expect(line).not.toContain('STRADDLE');
  });

  it('redacts credentials in fixed string fields too', () => {
    const tail = ['FAKE', 'STAGE', 'abcdefghijklmnop'].join('_');
    const line = captured({ stage: `${'ya' + '29.'}${tail}` });
    expect(line).not.toContain(tail);
    expect(parse(line).stage).toBe('[redacted]');
  });

  it('hashes every uid-suffixed key (owner_uid, UID, userUid, owner-uid) to 8 hex chars only', () => {
    const fakeUid = ['FAKE', 'UID', 'ORIGINAL', 'xyz'].join('_');
    const expected = createHash('sha256').update(fakeUid).digest('hex').slice(0, 8);
    const line = captured({
      extra: { owner_uid: fakeUid, UID: fakeUid, userUid: fakeUid, 'owner-uid': fakeUid, nested: { callerUid: fakeUid } },
    });

    expect(line).not.toContain(fakeUid);
    expect(line).not.toContain('FAKE_UID');
    const parsed = parse(line);
    expect(parsed.owner_uid).toBe(expected);
    expect(parsed.UID).toBe(expected);
    expect(parsed.userUid).toBe(expected);
    expect(parsed['owner-uid']).toBe(expected);
    expect((parsed.nested as Record<string, unknown>).callerUid).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{8}$/);
  });

  it('truncates strings longer than 500 chars', () => {
    const parsed = parse(captured({ extra: { long: 'x'.repeat(2000), short: 'y'.repeat(500) } }));
    expect(parsed.long).toBe('x'.repeat(500));
    expect(parsed.short).toBe('y'.repeat(500));
  });

  it('does not let extra override fixed fields', () => {
    const parsed = parse(captured({ stage: 'real', extra: { stage: 'fake', ts: 'fake', job_id: 'fake' } }));
    expect(parsed.stage).toBe('real');
    expect(parsed.ts).toBe(FIXED_ISO);
    expect('job_id' in parsed).toBe(false);
  });

  it('never throws on circular references', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    circular.list = [circular];
    const line = captured({ extra: { circular } });
    expect(line).toContain('[circular]');
    expect(line).not.toContain('\n');
  });

  it('never throws when the sink throws or values are exotic', () => {
    const clock = new FixedClock(FIXED_ISO);
    expect(() =>
      log({ stage: 'x' }, { clock, sink: () => { throw new Error('sink failed'); } }),
    ).not.toThrow();
    const line = buildLogLine(
      { extra: { big: BigInt(5), nan: Number.NaN, fn: () => 1, sym: Symbol('s'), date: new Date(0) } },
      new Date(FIXED_ISO),
    );
    const parsed = parse(line);
    expect(parsed.big).toBe('5');
    expect(parsed.nan).toBeNull();
    expect(parsed.date).toBe('1970-01-01T00:00:00.000Z');
  });

  it('buildLogLine is pure and uses the given time', () => {
    const a = buildLogLine({ stage: 's' }, new Date(FIXED_ISO));
    const b = buildLogLine({ stage: 's' }, new Date(FIXED_ISO));
    expect(a).toBe(b);
    expect(parse(a).ts).toBe(FIXED_ISO);
  });

  it('default sink calls console.log exactly once with the line', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    log({ stage: 'boot', status: 'ok' }, { clock: new FixedClock(FIXED_ISO) });
    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0]?.[0]);
    expect(parse(line).stage).toBe('boot');
  });

  it('default clock is SystemClock (ts is a valid ISO string)', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    log({ stage: 'boot' });
    const parsed = parse(String(spy.mock.calls[0]?.[0]));
    expect(new Date(String(parsed.ts)).toISOString()).toBe(parsed.ts);
  });
});
