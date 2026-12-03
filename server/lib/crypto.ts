import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time secret comparison.
 * Both inputs are hashed to fixed 32-byte SHA-256 digests before timingSafeEqual,
 * preventing RangeError on mismatched lengths.
 * Empty or undefined inputs always return false.
 */
export function safeSecretEqual(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || expected.length === 0) {
    return false;
  }
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}
