import type { UsageDaily } from '../../../shared/types/entities.js';
import { CALL_MIN_START_REMAINING_SEC, LECTURE_MAX_SEC } from '../../config/caps.js';
import { capLimit, type CapBucket } from './buckets.js';

/**
 * 상한 판정 공통(S5-3). 순수 함수만 둔다: 카운터를 읽어 넘을지 판정하고, 쓰기는 각 소유 모듈 함수가 한다.
 * 경계: 「상한값」까지는 허용, 「상한값 + 1」이 429다.
 *  - 통화 초: 순사용(사용 − 보상, 0 아래로 안 감)으로 남은 초가 60초 미만이면 시작 거부(`CAP_CALL_SEC`). 통화 중 0초는 `limit_reached`.
 *  - 통화 시작: 이미 8회 시작했으면 9번째가 `CAP_CALL_STARTS`.
 *  - 강의 생성: 성공 2회(real)면 3번째가 `CAP_LECTURE`.
 *  - TTS: 성공분에 한 편(최대 370초)을 더해 1,200초(real)를 넘으면, 또는 실패 합성분이 600초에 이르면 `CAP_TTS`. 두 카운터는 따로 센다.
 *  - 코치: 40건 보냈으면 41번째가 `CAP_COACH`.
 */

export type CapCode = 'CAP_CALL_SEC' | 'CAP_CALL_STARTS' | 'CAP_LECTURE' | 'CAP_TTS' | 'CAP_COACH';

export const CAP_CODES: readonly CapCode[] = ['CAP_CALL_SEC', 'CAP_CALL_STARTS', 'CAP_LECTURE', 'CAP_TTS', 'CAP_COACH'];

export function isCapCode(code: string): code is CapCode {
  return (CAP_CODES as readonly string[]).includes(code);
}

type CallCounters = Pick<UsageDaily, 'call_sec_used' | 'call_sec_refunded' | 'call_starts'>;
type LectureCounters = Pick<UsageDaily, 'lecture_success' | 'tts_sec_success' | 'tts_sec_failed'>;
type CoachCounters = Pick<UsageDaily, 'coach_msgs'>;

/** 상한에 넣는 통화 초. 보상분(서버 이상 끊김)은 빼고, 보상분이 사용분보다 커도 0 아래로 내려가지 않는다. */
export function netCallSec(usage: Pick<UsageDaily, 'call_sec_used' | 'call_sec_refunded'> | null): number {
  if (usage === null) return 0;
  return Math.max(0, usage.call_sec_used - usage.call_sec_refunded);
}

/** 남은 통화 초(0 이상). */
export function remainingCallSecFor(bucket: CapBucket, usage: Pick<UsageDaily, 'call_sec_used' | 'call_sec_refunded'> | null): number {
  return Math.max(0, capLimit(bucket, 'call_sec') - netCallSec(usage));
}

/** 통화 시작(API-10) 판정. 남은 초를 먼저, 그다음 시작 횟수를 본다. */
export function callStartCap(bucket: CapBucket, usage: CallCounters | null): CapCode | null {
  if (remainingCallSecFor(bucket, usage) < CALL_MIN_START_REMAINING_SEC) return 'CAP_CALL_SEC';
  if ((usage?.call_starts ?? 0) >= capLimit(bucket, 'call_starts')) return 'CAP_CALL_STARTS';
  return null;
}

/** 강의 한 편을 더 만들 수 있는가(수동 재생성 API-24). 횟수를 먼저, 그다음 TTS 두 카운터를 본다. */
export function lectureGenerateCap(bucket: CapBucket, usage: LectureCounters | null): CapCode | null {
  if ((usage?.lecture_success ?? 0) >= capLimit(bucket, 'lecture_success')) return 'CAP_LECTURE';
  if (ttsSuccessWouldExceed(bucket, usage?.tts_sec_success ?? 0, LECTURE_MAX_SEC)) return 'CAP_TTS';
  if (ttsFailedCapReached(bucket, usage?.tts_sec_failed ?? 0)) return 'CAP_TTS';
  return null;
}

/** 성공 합성 초에 `addSec`를 더하면 상한을 넘는가(1,200초 정확히는 허용). */
export function ttsSuccessWouldExceed(bucket: CapBucket, successSec: number, addSec: number): boolean {
  return successSec + addSec > capLimit(bucket, 'tts_sec_success');
}

/** 실패 합성 초가 상한(600초)에 이르렀는가. 이르면 추가 합성을 하지 않는다. */
export function ttsFailedCapReached(bucket: CapBucket, failedSec: number): boolean {
  return failedSec >= capLimit(bucket, 'tts_sec_failed');
}

/** 코치 메시지 한 건을 더 받을 수 있는가. */
export function coachMessageCap(bucket: CapBucket, usage: CoachCounters | null): CapCode | null {
  return (usage?.coach_msgs ?? 0) >= capLimit(bucket, 'coach_msgs') ? 'CAP_COACH' : null;
}
