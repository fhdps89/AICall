import { describe, expect, it } from 'vitest';
import { safeSecretEqual } from '../../../server/lib/crypto.js';

const FAKE_EXPECTED = 'FAKE_EXPECTED_SECRET_0123456789ABCDEF';

describe('server/lib/crypto safeSecretEqual', () => {
  it('returns true when provided matches expected', () => {
    expect(safeSecretEqual(FAKE_EXPECTED, FAKE_EXPECTED)).toBe(true);
  });

  it('returns false when same length but different characters', () => {
    const wrongSameLen = 'FAKE_EXPECTED_SECRET_0123456789ABCDEG';
    expect(wrongSameLen.length).toBe(FAKE_EXPECTED.length);
    expect(safeSecretEqual(wrongSameLen, FAKE_EXPECTED)).toBe(false);
  });

  it('returns false without throwing when lengths differ', () => {
    expect(safeSecretEqual('FAKE_SHORT', FAKE_EXPECTED)).toBe(false);
    expect(safeSecretEqual(`${FAKE_EXPECTED}_EXTRA_SUFFIX`, FAKE_EXPECTED)).toBe(false);
  });

  it('returns false when provided or expected is empty or undefined', () => {
    expect(safeSecretEqual(undefined, FAKE_EXPECTED)).toBe(false);
    expect(safeSecretEqual('', FAKE_EXPECTED)).toBe(false);
    expect(safeSecretEqual(FAKE_EXPECTED, '')).toBe(false);
    expect(safeSecretEqual('', '')).toBe(false);
  });
});
