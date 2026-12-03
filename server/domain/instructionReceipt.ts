import type { OpsAlertCode } from '../../shared/types/common.js';
import { refundsCallSec } from './stateMachines.js';

/**
 * 지시서 수신 판정(S2-1). 첫 턴과 재연결 첫 턴의 `usage.promptTokenCount`가 `instruction_tokens`의 0.9배보다
 * 작을 때만 실패다(정확히 0.9배는 통과). `instruction_tokens`는 `Llm.countTokens`가 준 값이고, 이 파일은
 * 토큰을 직접 세지 않는다(오프라인 계산으로 판정 금지).
 */

/** 0.9배 = 9/10. 부동소수 오차를 피하려고 정수 곱셈으로 비교한다. */
export const RECEIPT_RATIO_NUMERATOR = 9;
export const RECEIPT_RATIO_DENOMINATOR = 10;

/**
 * `promptTokenCount`가 오지 않은(null) 경우의 처리 `[미확인]`(S0-3 실측 전).
 * - `pass_when_missing`: 판정 불가로 통과시키고 `unverified`로 표시한다(실패는 0.9배 미만만이라는 규칙을 지킨다).
 * - `fail_when_missing`: 값이 안 오면 실패. S0-3에서 첫 턴 값이 항상 온다고 확인되면 이쪽을 검토한다.
 */
export type ReceiptCheckMode = 'pass_when_missing' | 'fail_when_missing';
export const RECEIPT_CHECK_MODE: ReceiptCheckMode = 'pass_when_missing';

export type ReceiptPhase = 'first_turn' | 'reconnect_first_turn';

export type ReceiptVerdict =
  | { ok: true; status: 'received' | 'unverified' }
  | { ok: false; status: 'short' | 'missing' };

export function checkInstructionReceipt(
  input: { promptTokenCount: number | null | undefined; instructionTokens: number },
  mode: ReceiptCheckMode = RECEIPT_CHECK_MODE,
): ReceiptVerdict {
  const { promptTokenCount, instructionTokens } = input;
  if (!Number.isInteger(instructionTokens) || instructionTokens <= 0) {
    throw new RangeError('checkInstructionReceipt: instructionTokens must be a positive integer from Llm.countTokens');
  }
  if (promptTokenCount === null || promptTokenCount === undefined || !Number.isFinite(promptTokenCount)) {
    return mode === 'fail_when_missing' ? { ok: false, status: 'missing' } : { ok: true, status: 'unverified' };
  }
  const short = promptTokenCount * RECEIPT_RATIO_DENOMINATOR < instructionTokens * RECEIPT_RATIO_NUMERATOR;
  return short ? { ok: false, status: 'short' } : { ok: true, status: 'received' };
}

export interface ReceiptFailureOutcome {
  end_reason: 'instruction_missing';
  /** 첫 턴은 connecting → failed, 재연결 첫 턴은 live → ended_interrupted(SM-1). */
  call_status: 'failed' | 'ended_interrupted';
  /** 두 경우 모두 하루 상한을 차감하지 않는다(첫 턴은 애초에 차감 전, 재연결 첫 턴은 `refundsCallSec`로 보상). */
  deducts_cap: false;
  refunds_call_sec: boolean;
  ops_alert_code: Extract<OpsAlertCode, 'INSTRUCTION_MISSING'>;
}

export function receiptFailureOutcome(phase: ReceiptPhase): ReceiptFailureOutcome {
  return {
    end_reason: 'instruction_missing',
    call_status: phase === 'first_turn' ? 'failed' : 'ended_interrupted',
    deducts_cap: false,
    refunds_call_sec: phase === 'first_turn' ? false : refundsCallSec('instruction_missing'),
    ops_alert_code: 'INSTRUCTION_MISSING',
  };
}
