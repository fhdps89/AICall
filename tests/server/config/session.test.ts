import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWED_ORIGINS, parseAllowedOrigins } from '../../../server/config/session.js';

describe('parseAllowedOrigins', () => {
  it('falls back to the default when unset or blank', () => {
    expect(parseAllowedOrigins({})).toEqual(DEFAULT_ALLOWED_ORIGINS);
    expect(parseAllowedOrigins({ ONCALL_V2_ALLOWED_ORIGINS: ' , ' })).toEqual(DEFAULT_ALLOWED_ORIGINS);
  });

  it('splits on commas, trims, and drops trailing slashes', () => {
    expect(parseAllowedOrigins({ ONCALL_V2_ALLOWED_ORIGINS: 'http://localhost:5173/ , https://a.example.test' })).toEqual([
      'http://localhost:5173',
      'https://a.example.test',
    ]);
  });
});
