import type { AccountKind } from '../../../shared/types/common.js';
import { DAILY_CAP_TABLE } from '../../config/caps.js';

/**
 * 상한 버킷(S5-3). 버킷은 계정 종류(`real`·`test`)이고 카운터는 계정마다 `usage_daily/{uid}_{date}` 한 문서다.
 * 그래서 test 계정이 상한을 다 써도 real 계정의 카운터·상한은 그대로다(공유 카운터가 없다).
 * 상한값은 `config/caps.ts`의 §6.3 표에서만 읽는다.
 */

export type CapBucket = AccountKind;
export type CapCounter = keyof typeof DAILY_CAP_TABLE;

export const CAP_COUNTERS = Object.keys(DAILY_CAP_TABLE) as CapCounter[];

/** 계정 종류가 곧 버킷이다. 알 수 없는 값은 더 엄한 real로 본다. */
export function capBucketOf(kind: AccountKind | string): CapBucket {
  return kind === 'test' ? 'test' : 'real';
}

export function capLimit(bucket: CapBucket, counter: CapCounter): number {
  return DAILY_CAP_TABLE[counter][bucket];
}

/** 한 버킷의 상한 전부(§6.3 표의 한 열). */
export function capLimitsFor(bucket: CapBucket): Record<CapCounter, number> {
  const limits = {} as Record<CapCounter, number>;
  for (const counter of CAP_COUNTERS) limits[counter] = capLimit(bucket, counter);
  return limits;
}
