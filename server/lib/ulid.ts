import { randomBytes } from 'node:crypto';
import type { Clock } from '../adapters/clock.js';
import type { Ulid } from '../../shared/types/common.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford Base32 (I, L, O, U 제외)
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;
const MAX_TIME_MS = 2 ** 48 - 1;
const RANDOM_MAX = (1n << 80n) - 1n;

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// 같은 밀리초 안에서 단조 증가를 지키기 위한 마지막 발급 상태. import 때 부작용은 없다.
let lastTimeMs = -1;
let lastRandom = 0n;

function encode(value: bigint, length: number): string {
  let rest = value;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET.charAt(Number(rest & 31n)) + out;
    rest >>= 5n;
  }
  return out;
}

function freshRandom(): bigint {
  return BigInt(`0x${randomBytes(10).toString('hex')}`);
}

export function isUlid(value: unknown): value is Ulid {
  return typeof value === 'string' && ULID_PATTERN.test(value);
}

/**
 * 26자 Crockford Base32 ULID. 시각은 주입된 Clock, 난수는 node:crypto.
 * 같은 밀리초에 다시 부르면 난수부를 1 올려 사전순 증가를 보장한다.
 */
export function newUlid(clock: Clock): Ulid {
  const timeMs = clock.now().getTime();
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs > MAX_TIME_MS) {
    throw new RangeError('newUlid: clock time out of ULID range');
  }
  let random: bigint;
  if (timeMs === lastTimeMs) {
    random = lastRandom + 1n;
    if (random > RANDOM_MAX) {
      throw new RangeError('newUlid: random part overflow within one millisecond');
    }
  } else {
    random = freshRandom();
  }
  lastTimeMs = timeMs;
  lastRandom = random;
  return encode(BigInt(timeMs), TIME_CHARS) + encode(random, RANDOM_CHARS);
}
