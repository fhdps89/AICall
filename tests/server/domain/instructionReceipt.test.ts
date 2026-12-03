import { describe, expect, it } from 'vitest';
import {
  RECEIPT_CHECK_MODE,
  checkInstructionReceipt,
  receiptFailureOutcome,
} from '../../../server/domain/instructionReceipt.js';
import { assertTransition } from '../../../server/domain/stateMachines.js';

describe('checkInstructionReceipt (0.9x boundary)', () => {
  it('fails only below 0.9x of instruction_tokens; exactly 0.9x passes', () => {
    expect(checkInstructionReceipt({ promptTokenCount: 899, instructionTokens: 1000 })).toEqual({ ok: false, status: 'short' });
    expect(checkInstructionReceipt({ promptTokenCount: 900, instructionTokens: 1000 })).toEqual({ ok: true, status: 'received' });
    expect(checkInstructionReceipt({ promptTokenCount: 901, instructionTokens: 1000 })).toEqual({ ok: true, status: 'received' });
    // 0.9배가 정수가 아닌 경우(10토큰 → 9, 11토큰 → 9.9): 정수 비교라 부동소수 오차가 없다
    expect(checkInstructionReceipt({ promptTokenCount: 9, instructionTokens: 10 }).ok).toBe(true);
    expect(checkInstructionReceipt({ promptTokenCount: 8, instructionTokens: 10 }).ok).toBe(false);
    expect(checkInstructionReceipt({ promptTokenCount: 9, instructionTokens: 11 }).ok).toBe(false);
    expect(checkInstructionReceipt({ promptTokenCount: 10, instructionTokens: 11 }).ok).toBe(true);
    expect(checkInstructionReceipt({ promptTokenCount: 0, instructionTokens: 1 }).ok).toBe(false);
  });

  it('passes a prompt count far above the instruction (history and kickoff add tokens)', () => {
    expect(checkInstructionReceipt({ promptTokenCount: 12_000, instructionTokens: 600 }).ok).toBe(true);
  });

  it('handles a missing promptTokenCount by RECEIPT_CHECK_MODE', () => {
    expect(RECEIPT_CHECK_MODE).toBe('pass_when_missing');
    expect(checkInstructionReceipt({ promptTokenCount: null, instructionTokens: 600 })).toEqual({ ok: true, status: 'unverified' });
    expect(checkInstructionReceipt({ promptTokenCount: undefined, instructionTokens: 600 })).toEqual({ ok: true, status: 'unverified' });
    expect(checkInstructionReceipt({ promptTokenCount: null, instructionTokens: 600 }, 'fail_when_missing')).toEqual({
      ok: false,
      status: 'missing',
    });
    // 값이 왔다면 모드와 무관하게 0.9배 규칙이다
    expect(checkInstructionReceipt({ promptTokenCount: 100, instructionTokens: 600 }, 'pass_when_missing').ok).toBe(false);
    expect(checkInstructionReceipt({ promptTokenCount: 600, instructionTokens: 600 }, 'fail_when_missing').ok).toBe(true);
  });

  it('requires instruction_tokens from Llm.countTokens (no offline estimate)', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => checkInstructionReceipt({ promptTokenCount: 100, instructionTokens: bad })).toThrow(RangeError);
    }
  });
});

describe('receiptFailureOutcome', () => {
  it('first turn: connecting -> failed, no cap deduction, INSTRUCTION_MISSING', () => {
    const outcome = receiptFailureOutcome('first_turn');
    expect(outcome).toEqual({
      end_reason: 'instruction_missing',
      call_status: 'failed',
      deducts_cap: false,
      refunds_call_sec: false,
      ops_alert_code: 'INSTRUCTION_MISSING',
    });
    expect(() => assertTransition('SM-1', 'connecting', outcome.call_status)).not.toThrow();
  });

  it('reconnect first turn: live -> ended_interrupted with the call seconds refunded', () => {
    const outcome = receiptFailureOutcome('reconnect_first_turn');
    expect(outcome.call_status).toBe('ended_interrupted');
    expect(outcome.refunds_call_sec).toBe(true);
    expect(outcome.deducts_cap).toBe(false);
    expect(() => assertTransition('SM-1', 'live', outcome.call_status, { end_reason: outcome.end_reason })).not.toThrow();
  });
});
