import { describe, expect, test } from 'vitest';
import {
  ECHO_GATE_TAIL_MS,
  createEchoGate,
  onAiAudio,
  onInterrupted,
  onTurnComplete,
  setMuted,
  shouldSendMic,
} from '../../../client/src/call/echoGate.js';

describe('echoGate', () => {
  test('처음에는 연결돼 있으면 마이크를 보낸다, 연결이 없으면 보내지 않는다', () => {
    const gate = createEchoGate();
    expect(shouldSendMic(gate, 0, true)).toBe(true);
    expect(shouldSendMic(gate, 0, false)).toBe(false);
  });

  test('AI 발화 중에는 마이크를 보내지 않는다(turnComplete 전에는 계속 닫힘)', () => {
    const gate = createEchoGate();
    onAiAudio(gate);
    expect(shouldSendMic(gate, 1_000, true)).toBe(false);
    expect(shouldSendMic(gate, 60_000, true)).toBe(false);
  });

  test('음소거면 보내지 않고, 해제하면 다시 보낸다', () => {
    const gate = createEchoGate();
    setMuted(gate, true);
    expect(shouldSendMic(gate, 0, true)).toBe(false);
    setMuted(gate, false);
    expect(shouldSendMic(gate, 0, true)).toBe(true);
  });

  test('turnComplete 뒤 재생 큐 잔여 + 50ms에 다시 연다(그 직전까지는 닫힘)', () => {
    const gate = createEchoGate();
    onAiAudio(gate);
    onTurnComplete(gate, 1_000, 300);
    expect(shouldSendMic(gate, 1_349, true)).toBe(false);
    expect(shouldSendMic(gate, 1_350, true)).toBe(true);
    expect(shouldSendMic(gate, 1_351, true)).toBe(true);
  });

  test('잔여가 0이어도 최소 50ms 뒤에 연다', () => {
    const gate = createEchoGate();
    onAiAudio(gate);
    onTurnComplete(gate, 2_000, 0);
    expect(shouldSendMic(gate, 2_000 + ECHO_GATE_TAIL_MS - 1, true)).toBe(false);
    expect(shouldSendMic(gate, 2_000 + ECHO_GATE_TAIL_MS, true)).toBe(true);
  });

  test('turnComplete 뒤 새 AI 오디오가 오면 예약된 재개방이 취소된다', () => {
    const gate = createEchoGate();
    onAiAudio(gate);
    onTurnComplete(gate, 0, 100);
    onAiAudio(gate);
    expect(shouldSendMic(gate, 10_000, true)).toBe(false);
  });

  test('열린 뒤에도 음소거면 닫혀 있다', () => {
    const gate = createEchoGate();
    onAiAudio(gate);
    onTurnComplete(gate, 0, 0);
    setMuted(gate, true);
    expect(shouldSendMic(gate, 1_000, true)).toBe(false);
  });

  test('interrupted면 바로 연다', () => {
    const gate = createEchoGate();
    onAiAudio(gate);
    onInterrupted(gate);
    expect(shouldSendMic(gate, 0, true)).toBe(true);
  });
});
