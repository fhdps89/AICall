/**
 * 코치 제안 카드의 만료·빠른 답 판정 순수 함수(S5b-1). 현행 `src/data/coachProposalGate.ts`(AICall main b167296)를 이식했다.
 *
 * 그대로 가져온 규칙: 상태가 `proposed`인 카드만 적용, 빠른 답(「응」 등)은 이번 대화에서 만든 카드만,
 * 만든 지 10분(`QUICK_APPROVE_MAX_AGE_MS`) 넘은 카드와 미래 시각(1분 넘게 앞선) 카드는 만료로 차단.
 * 지운 분기: QA 미리보기 3중 차단(`qaPreview`·`QA_PREVIEW_*`·`resolveQaProgressQuickReply`, test 계정 분리로 대체)과
 * 앱이 스스로 만든 시스템 제안(`source='system'`·`expiresAt`, OPIc 모의시험 제안용이라 V2 범위 밖).
 */

export const QUICK_APPROVE_MAX_AGE_MS = 10 * 60 * 1000;
export const FUTURE_SKEW_MS = 60 * 1000;

export interface GateChange {
  change_id: string;
  status: string;
  /** 제안 시각 ms. */
  proposed_at_ms: number;
  coach_session_id: string;
}

export const EXPIRED_REPLY = '이 제안은 10분이 지나 만료됐어요. 코치에게 다시 요청해 주세요.';
export const NOT_PENDING_REPLY = '이미 처리된 제안이에요';
export const NOT_IN_SESSION_REPLY = '이번 대화에서 만든 제안만 바로 답장으로 승인할 수 있어요. 카드의 버튼을 눌러 주세요.';

export type GateResult =
  | { ok: true }
  | { ok: false; reason: 'not_pending' | 'not_in_session' | 'expired'; reply: string };

/**
 * 지금 이 카드를 적용할 수 있는지. 빠른 답이면 같은 대화(`sessionId`) 카드만 받는다.
 * 경계: 만든 뒤 정확히 10분까지 허용, 10분 + 1ms부터 만료.
 */
export function canApplyPendingProposal(
  change: GateChange,
  o: { nowMs: number; viaQuickReply: boolean; sessionId?: string },
): GateResult {
  if (change.status !== 'proposed') return { ok: false, reason: 'not_pending', reply: NOT_PENDING_REPLY };
  if (o.viaQuickReply && change.coach_session_id !== o.sessionId) {
    return { ok: false, reason: 'not_in_session', reply: NOT_IN_SESSION_REPLY };
  }
  if (!Number.isFinite(change.proposed_at_ms)) return { ok: false, reason: 'expired', reply: EXPIRED_REPLY };
  if (o.nowMs - change.proposed_at_ms > QUICK_APPROVE_MAX_AGE_MS) return { ok: false, reason: 'expired', reply: EXPIRED_REPLY };
  if (change.proposed_at_ms > o.nowMs + FUTURE_SKEW_MS) return { ok: false, reason: 'expired', reply: EXPIRED_REPLY };
  return { ok: true };
}

/** 빠른 답의 대상 카드(현행 `selectQuickReplyTarget`): 이번 대화의 대기 카드 중 아직 유효한 것이 하나뿐일 때만. */
export function selectQuickReplyTarget<T extends GateChange>(
  changes: readonly T[],
  o: { nowMs: number; sessionId: string },
): { kind: 'none' } | { kind: 'one'; change: T } | { kind: 'many' } | { kind: 'expired' } {
  const inSession = changes.filter((c) => c.status === 'proposed' && c.coach_session_id === o.sessionId);
  if (inSession.length === 0) return { kind: 'none' };
  const valid = inSession.filter((c) => canApplyPendingProposal(c, { nowMs: o.nowMs, viaQuickReply: true, sessionId: o.sessionId }).ok);
  if (valid.length === 1) return { kind: 'one', change: valid[0] as T };
  if (valid.length >= 2) return { kind: 'many' };
  return { kind: 'expired' };
}

/** 카드가 아직 열려 있는지(대기 + 10분 안). CoachState의 열린 카드 목록이 쓴다. */
export function isOpenCard(change: GateChange, nowMs: number): boolean {
  return canApplyPendingProposal(change, { nowMs, viaQuickReply: false }).ok;
}
