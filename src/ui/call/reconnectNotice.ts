/**
 * 재연결 안내 배너·상태 표시 지연 판정(순수 모듈, React 비의존).
 * 순간적인 소켓 전환 시 배너가 깜빡이지 않도록 일정 시간(기본 1500ms) 이후에만 표시한다.
 */

export const RECONNECT_NOTICE_DELAY_MS = 1500;

export type CallUiStatus = "connecting" | "connected" | "reconnecting" | "closed" | "error";

export function shouldShowReconnectNotice(a: {
  status: CallUiStatus;
  reconnectingSinceMs: number | null;
  nowMs: number;
  delayMs?: number;
}): boolean {
  if (a.status !== "reconnecting" || a.reconnectingSinceMs === null) {
    return false;
  }
  const delay = a.delayMs ?? RECONNECT_NOTICE_DELAY_MS;
  return a.nowMs - a.reconnectingSinceMs >= delay;
}

export function reconnectNoticeRemainingMs(a: {
  reconnectingSinceMs: number;
  nowMs: number;
  delayMs?: number;
}): number {
  const delay = a.delayMs ?? RECONNECT_NOTICE_DELAY_MS;
  return Math.max(0, a.reconnectingSinceMs + delay - a.nowMs);
}

/**
 * 타이머로 확정된 boolean 상태(`noticeVisible`)를 바탕으로 배너 노출과 표시 상태를 결정한다.
 * `Date.now()` 재판정 시 브라우저 타이머 지터로 경계값(1499ms)에서 숨겨지는 문제를 피한다.
 */
export function resolveReconnectUiState(a: {
  status: CallUiStatus;
  noticeVisible: boolean;
}): { showReconnectNotice: boolean; displayStatus: CallUiStatus } {
  const showReconnectNotice = a.status === "reconnecting" && a.noticeVisible;
  const displayStatus = a.status === "reconnecting" && !showReconnectNotice ? "connected" : a.status;
  return { showReconnectNotice, displayStatus };
}

export interface ReconnectCopy {
  /** Banner under the header while reconnecting. */
  banner: string;
  /** Short line above the (hidden) command buttons. */
  footerHint: string;
  /** Offer 「끝내고 복기」: reconnecting has failed for a while, so the learner may prefer to stop here. */
  offerEndAndReview: boolean;
}

/**
 * CL-13: the banner used to say "대화는 그대로 이어져요" for the whole ~3 minutes a failing reconnect can take. The
 * wording now follows how many reconnect rounds already failed, and after `endOfferRounds` the learner can end the
 * call and go to the review (what was recorded so far is kept).
 */
export function reconnectCopy(failedRounds: number, endOfferRounds = 2): ReconnectCopy {
  if (failedRounds >= endOfferRounds) {
    return {
      banner: "연결이 계속 안 돼요. 지금까지 한 대화는 저장돼 있어요. 조금 더 기다리거나, 여기서 끝내고 복기할 수 있어요.",
      footerHint: "연결이 안 돼 버튼을 쓸 수 없어요. 기다리거나 끝내고 복기하세요.",
      offerEndAndReview: true,
    };
  }
  if (failedRounds >= 1) {
    return {
      banner: "다시 연결하는 데 시간이 걸리고 있어요. 잠시만 기다려 주세요.",
      footerHint: "다시 연결되면 버튼을 쓸 수 있어요.",
      offerEndAndReview: false,
    };
  }
  return {
    banner: "연결이 잠깐 끊겨 다시 잇는 중이에요. 대화는 그대로 이어져요.",
    footerHint: "다시 연결되면 버튼을 쓸 수 있어요.",
    offerEndAndReview: false,
  };
}
