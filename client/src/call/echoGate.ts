// 출처: 구 앱 src/voice/VoiceCallEngine.ts(6bb6ae7^)의 캡처 콜백(handoff/S2-2/echoGate_excerpt.ts). 원본에는 별도 모듈이 없어 조건만 옮겼다.
//  - AI가 말하는 중이거나 음소거면 마이크 PCM을 보내지 않는다.
//  - 연결이 열려 있지 않으면 보내지 않는다.
//  - turnComplete 뒤에는 재생 큐 잔여 시간 + 50ms(최소 50ms) 뒤에 게이트를 연다.
//  - interrupted면 바로 연다.
// 원본은 setTimeout으로 게이트를 열었다. 여기서는 같은 시각을 기록해 두고 캡처 콜백이 올 때 현재 시각과 비교한다(같은 동작, 시험 가능).
// 이 파일은 DOM·다른 모듈을 가져오지 않는다.

export const ECHO_GATE_TAIL_MS = 50;

export interface EchoGateState {
  /** AI 오디오가 재생 중이거나 재생을 앞두고 있다. */
  speaking: boolean;
  muted: boolean;
  /** turnComplete 뒤 게이트를 열 시각(ms). 없으면 null. */
  reopenAtMs: number | null;
}

export function createEchoGate(): EchoGateState {
  return { speaking: false, muted: false, reopenAtMs: null };
}

/** AI 오디오 조각을 받았다: 게이트를 닫는다(예약된 재개방도 취소). */
export function onAiAudio(state: EchoGateState): void {
  state.speaking = true;
  state.reopenAtMs = null;
}

/** AI 턴이 끝났다: 재생 큐 잔여 + 50ms 뒤(최소 50ms)에 연다. */
export function onTurnComplete(state: EchoGateState, nowMs: number, remainingPlayMs: number): void {
  state.reopenAtMs = nowMs + Math.max(ECHO_GATE_TAIL_MS, remainingPlayMs + ECHO_GATE_TAIL_MS);
}

/** 끼어들기(interrupted): 재생을 끊고 바로 연다. */
export function onInterrupted(state: EchoGateState): void {
  state.speaking = false;
  state.reopenAtMs = null;
}

export function setMuted(state: EchoGateState, muted: boolean): void {
  state.muted = muted;
}

/** 캡처 콜백마다 부른다. 이 프레임을 서버로 보내도 되는가. */
export function shouldSendMic(state: EchoGateState, nowMs: number, connected: boolean): boolean {
  if (state.speaking && state.reopenAtMs !== null && nowMs >= state.reopenAtMs) {
    state.speaking = false;
    state.reopenAtMs = null;
  }
  return connected && !state.muted && !state.speaking;
}
