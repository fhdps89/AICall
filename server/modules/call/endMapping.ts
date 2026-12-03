import type { CallStatus, EndReason } from '../../../shared/types/entities.js';
import { assertTransition, callStatusForEndReason, refundsCallSec } from '../../domain/stateMachines.js';

/**
 * §3.2 종료 사유 → 상태 → 하루 상한 보상.
 *   user_hangup → ended(없음), limit_reached → ended(없음), network_drop → ended_interrupted(없음),
 *   server_restart·engine_error·instruction_missing → ended_interrupted(보상), reconnect_exhausted → ended_interrupted(없음).
 * 판정 자체는 `stateMachines`의 `callStatusForEndReason`·`refundsCallSec`이 하고, 이 파일은 전이 검사와 상한 차감 규칙을 묶는다.
 */

export interface EndOutcome {
  status: 'ended' | 'ended_interrupted';
  /** true면 사용한 초만큼 `call_sec_refunded`를 더한다(남은 상한이 그대로 돌아온다). */
  refund: boolean;
}

export function endOutcome(reason: EndReason): EndOutcome {
  return { status: callStatusForEndReason(reason), refund: refundsCallSec(reason) };
}

export interface EndTransitionInput {
  /** 지금 문서의 상태. */
  from: CallStatus;
  reason: EndReason;
  /** 엔진이 스스로 낸 치명 오류(`LiveEvent` error)로 끝나는가. */
  engineFatal: boolean;
  /** 아직 첫 오디오 프레임을 클라이언트로 내보내지 않았는가. */
  beforeFirstAudio: boolean;
}

export interface EndTransition {
  status: 'ended' | 'ended_interrupted' | 'failed';
  /** `call_sec_used`에 통화 초를 더하는가. `failed`는 상한을 차감하지 않는다. */
  charge: boolean;
  refund: boolean;
}

/**
 * 통화 종료 전이. `live → failed`는 첫 오디오 프레임 출력 전의 치명적 엔진 오류에만 쓴다([보완 확정안]).
 * 그 밖에는 사유 표대로 `ended`/`ended_interrupted`. 허용 밖 전이(예: 이미 끝난 통화)는 `InvalidTransitionError`(409).
 */
export function resolveEndTransition(input: EndTransitionInput): EndTransition {
  if (input.from === 'live' && input.engineFatal && input.beforeFirstAudio && input.reason === 'engine_error') {
    assertTransition('SM-1', 'live', 'failed', { end_reason: input.reason, before_first_audio: true });
    return { status: 'failed', charge: false, refund: false };
  }
  const outcome = endOutcome(input.reason);
  assertTransition('SM-1', input.from, outcome.status, { end_reason: input.reason });
  return { status: outcome.status, charge: true, refund: outcome.refund };
}

/** 시작 전 실패(`created`/`connecting` → `failed`). 상한을 차감하지 않는다. 허용 밖이면 409. */
export function resolveSetupFailure(from: CallStatus): void {
  assertTransition('SM-1', from, 'failed');
}

/** 통화 초를 사용량 증분으로 바꾼다. 보상 사유면 같은 초를 보상분에도 더한다. */
export function usageDelta(durationSec: number, transition: EndTransition): { used: number; refunded: number } {
  if (!transition.charge || durationSec <= 0) {
    return { used: 0, refunded: 0 };
  }
  return { used: durationSec, refunded: transition.refund ? durationSec : 0 };
}
