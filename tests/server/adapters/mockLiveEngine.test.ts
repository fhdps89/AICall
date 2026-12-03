import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import type { BuiltInstruction, LiveEvent, LiveSessionInfo } from '../../../server/adapters/liveEngine.js';
import { MAX_CONSECUTIVE_RECONNECT_FAILURES } from '../../../server/adapters/live/liveCore.js';
import { MockLiveEngine, type MockTurn } from '../../../server/adapters/mock/mockLiveEngine.js';
import { MockLlm } from '../../../server/adapters/mock/mockLlm.js';
import { receiptFailureOutcome } from '../../../server/domain/instructionReceipt.js';
import { buildInstruction } from '../../../server/modules/call/instructionBuilder.js';
import { createTestEnv } from '../../helpers/createTestEnv.js';

const SESSION: LiveSessionInfo = { call_id: '01J00000000000000000000000', account_kind: 'test', curriculum_id: 'us_travel' };
const INSTRUCTION_TOKENS = 1000;

async function makeInstruction(tokens = INSTRUCTION_TOKENS): Promise<BuiltInstruction> {
  const llm = new MockLlm({ countTokens: () => tokens });
  return buildInstruction(
    {
      lessons: [{ title_en: 'Checking in at a hotel', goal_en: '', key_phrases_en: [] }],
      plan: { anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 },
      progress: { completed_calls: 0 },
      retrieval_goals: [],
    },
    { llm },
  );
}

const turn = (prompt: number | null, extra: Partial<MockTurn> = {}): MockTurn => ({ prompt_token_count: prompt, ...extra });
const ok = turn(1200); // 첫 턴 수신 통과(>= 900)

function newEngine(clock = new FixedClock('2026-12-03T00:00:00.000Z')): { engine: MockLiveEngine; events: LiveEvent[] } {
  const engine = new MockLiveEngine({ clock });
  const events: LiveEvent[] = [];
  engine.onEvent((e) => events.push(e));
  return { engine, events };
}

const types = (events: LiveEvent[]): string[] => events.map((e) => e.type);
const errors = (events: LiveEvent[]): Array<Extract<LiveEvent, { type: 'error' }>> =>
  events.filter((e): e is Extract<LiveEvent, { type: 'error' }> => e.type === 'error');

describe('first-turn receipt check (spec criterion 4)', () => {
  it('fails the call with instruction_missing when the first turn prompt is below 0.9x, without retrying', async () => {
    const instruction = await makeInstruction();
    const { engine, events } = newEngine();
    engine.queueConnections({ turns: [turn(899)] });
    await engine.start(SESSION, instruction);
    await engine.playTurn();

    expect(errors(events)).toEqual([{ type: 'error', code: 'instruction_missing', detail: expect.stringContaining('receipt_short') }]);
    expect(engine.sockets).toHaveLength(1); // 첫 턴은 재시도하지 않는다
    expect(engine.sockets[0]?.closed).toBe(true);

    const ended = await engine.end('user_hangup');
    expect(ended.end_reason).toBe('instruction_missing'); // 엔진이 정한 사유가 이긴다
    expect(ended.cost_usd).toBeGreaterThan(0); // 실패한 통화도 원가 집계
    // 호출자가 쓰는 처리: 통화 failed(상한 차감 없음) + INSTRUCTION_MISSING
    expect(receiptFailureOutcome('first_turn')).toMatchObject({
      call_status: 'failed',
      deducts_cap: false,
      ops_alert_code: 'INSTRUCTION_MISSING',
    });
  });

  it('exactly 0.9x passes, a missing prompt count follows RECEIPT_CHECK_MODE (pass), no error either way', async () => {
    for (const first of [turn(900), turn(null)]) {
      const instruction = await makeInstruction();
      const { engine, events } = newEngine();
      engine.queueConnections({ turns: [first] });
      await engine.start(SESSION, instruction);
      await engine.playTurn();
      expect(errors(events)).toEqual([]);
      expect(types(events)).toContain('turn_complete');
      await engine.end('user_hangup');
    }
  });

  it('sends instruction text once in setup and the kickoff once as the first user text', async () => {
    const instruction = await makeInstruction();
    const { engine } = newEngine();
    engine.queueConnections({ turns: [ok] });
    await engine.start(SESSION, instruction);
    expect(engine.sockets[0]).toMatchObject({ init_count: 1, instruction_text: instruction.text, texts: [instruction.kickoff_text] });
    await engine.end('user_hangup');
  });

  it('start rejects when the first connection fails (call goes connecting -> failed)', async () => {
    const { engine } = newEngine();
    engine.failNextConnections(1);
    await expect(engine.start(SESSION, await makeInstruction())).rejects.toThrow(/live connect failed/);
    expect(engine.sockets).toHaveLength(1);
    expect(engine.sockets[0]).toMatchObject({ init_count: 1, failed: true, closed: true });
  });

  it('emits transcripts with offsets and usage with running totals', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const { engine, events } = newEngine(clock);
    engine.queueConnections({ turns: [] });
    await engine.start(SESSION, await makeInstruction());
    clock.advanceBy(1500);
    await engine.playTurn(turn(1200, { ai_text: 'Hello!', user_text: 'Hi.', output_tokens: 30 }));
    expect(events.find((e) => e.type === 'live_transcript' && e.speaker === 'ai')).toMatchObject({ text: 'Hello!', offset_ms: 1500 });
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      prompt_token_count: 1200,
      total_tokens: 1230,
      compressions: 0,
      peak_prompt: 1200,
    });
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({ offset_ms: 1500 });
  });
});

describe('turn-boundary goAway resume (spec criterion 5)', () => {
  it('waits for the turn to complete, then resumes with the latest resume handle and one init per socket', async () => {
    const instruction = await makeInstruction();
    const { engine, events } = newEngine();
    engine.queueConnections({ turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] }, { turns: [turn(1400)] });
    await engine.start(SESSION, instruction);
    await engine.playTurn();

    const order = types(events);
    expect(order.indexOf('turn_complete')).toBeLessThan(order.indexOf('resumed')); // 턴 경계 뒤에 재개
    expect(order.indexOf('usage')).toBeLessThan(order.indexOf('resumed'));
    expect(events.find((e) => e.type === 'resumed')).toEqual({ type: 'resumed', attempt: 1 });
    expect(engine.sockets).toHaveLength(2);
    expect(engine.sockets[0]).toMatchObject({ resume_handle: undefined, closed: true });
    expect(engine.sockets[1]).toMatchObject({ resume_handle: 'H1', closed: false });
    expect(engine.sockets[1]?.texts).toEqual([]); // 재개 세션에는 킥오프를 다시 보내지 않는다
    for (const socket of engine.sockets) {
      expect(socket.init_count).toBe(1); // 소켓당 init 1회
      expect(socket.instruction_text).toBe(instruction.text); // 재개 소켓도 지시서를 setup으로 받는다
    }
    await engine.end('user_hangup');
  });

  it('resumes immediately when goAway arrives between turns', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections({ turns: [turn(1200, { resume_handle: 'H1' })] }, {});
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    expect(engine.sockets).toHaveLength(1);
    await engine.sendGoAway();
    expect(engine.sockets).toHaveLength(2);
    expect(engine.sockets[1]?.resume_handle).toBe('H1');
    expect(types(events).filter((t) => t === 'resumed')).toHaveLength(1);
    await engine.end('user_hangup');
  });

  it('resumes after an unexpected socket close too', async () => {
    const { engine } = newEngine();
    engine.queueConnections({ turns: [turn(1200, { resume_handle: 'H1' })] }, {});
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    await engine.dropConnection();
    expect(engine.sockets).toHaveLength(2);
    expect(engine.sockets[1]?.resume_handle).toBe('H1');
    await engine.end('user_hangup');
  });

  it('ends with engine_error when the socket closes before any resume handle exists', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections({});
    await engine.start(SESSION, await makeInstruction());
    await engine.dropConnection();
    expect(errors(events).map((e) => e.code)).toEqual(['engine_error']);
    expect(engine.sockets).toHaveLength(1);
    expect((await engine.end('network_drop')).end_reason).toBe('engine_error');
  });

  it('re-verifies the first turn after a reconnect: one retry, then instruction_missing', async () => {
    const instruction = await makeInstruction();
    const { engine, events } = newEngine();
    engine.queueConnections(
      { turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] },
      { turns: [turn(100, { resume_handle: 'H2' })] }, // 재연결 첫 턴 수신 실패
      { turns: [turn(100)] }, // 재시도 첫 턴도 실패
    );
    await engine.start(SESSION, instruction);
    await engine.playTurn(); // 첫 턴 통과 + goAway → 소켓 2
    expect(errors(events)).toEqual([]);
    await engine.playTurn(); // 소켓 2 첫 턴 실패 → 재시도 소켓 3
    expect(errors(events)).toEqual([]);
    expect(engine.sockets).toHaveLength(3);
    expect(engine.sockets[2]?.resume_handle).toBe('H2');
    await engine.playTurn(); // 소켓 3 첫 턴도 실패
    expect(errors(events)).toEqual([{ type: 'error', code: 'instruction_missing', detail: expect.any(String) }]);
    expect(engine.sockets).toHaveLength(3); // 더 시도하지 않는다
    expect(engine.sockets.every((s) => s.init_count === 1)).toBe(true);
    expect((await engine.end('user_hangup')).end_reason).toBe('instruction_missing');
    expect(receiptFailureOutcome('reconnect_first_turn').call_status).toBe('ended_interrupted');
  });

  it('a reconnect first turn that passes after one retry keeps the call alive and later reconnects get a fresh retry', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections(
      { turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] },
      { turns: [turn(100, { resume_handle: 'H2' })] }, // 첫 재연결 첫 턴 실패
      { turns: [turn(1500, { go_away: true, resume_handle: 'H3' })] }, // 재시도 성공 + 다시 goAway
      { turns: [turn(100, { resume_handle: 'H4' })] }, // 새 재연결 첫 턴 실패 → 재시도 1회가 새로 주어진다
      { turns: [turn(1600)] },
    );
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    await engine.playTurn();
    await engine.playTurn();
    await engine.playTurn();
    await engine.playTurn();
    expect(errors(events)).toEqual([]);
    expect(engine.sockets).toHaveLength(5);
    const ended = await engine.end('user_hangup');
    expect(ended.end_reason).toBe('user_hangup');
    expect(ended.usage.resumes).toBe(4);
  });

  it('5 consecutive reconnect failures end the call with reconnect_exhausted', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections({ turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] });
    engine.failNextConnections(MAX_CONSECUTIVE_RECONNECT_FAILURES);
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    expect(MAX_CONSECUTIVE_RECONNECT_FAILURES).toBe(5);
    expect(errors(events)).toEqual([{ type: 'error', code: 'reconnect_exhausted', detail: expect.stringContaining('failures=5') }]);
    expect(types(events)).not.toContain('resumed');
    expect(engine.sockets).toHaveLength(1 + 5);
    expect(engine.sockets.every((s) => s.init_count === 1)).toBe(true);
    expect((await engine.end('network_drop')).end_reason).toBe('reconnect_exhausted');
  });

  it('4 failures then a success is fine (attempt 5 succeeds)', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections({ turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] });
    engine.failNextConnections(4);
    engine.queueConnections({ turns: [turn(1300)] });
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    expect(errors(events)).toEqual([]);
    expect(events.find((e) => e.type === 'resumed')).toEqual({ type: 'resumed', attempt: 5 });
    expect(engine.sockets).toHaveLength(1 + 4 + 1);
    expect(engine.currentSocket).toMatchObject({ resume_handle: 'H1', failed: false, closed: false });
    expect(engine.sockets.every((s) => s.init_count === 1)).toBe(true);
    await engine.playTurn(); // 재연결 첫 턴도 통과
    expect(errors(events)).toEqual([]);
    await engine.end('user_hangup');
  });

  it('the failure count is consecutive: a success resets it before the next reconnect', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections({ turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] });
    engine.failNextConnections(4);
    engine.queueConnections({ turns: [turn(1300, { go_away: true, resume_handle: 'H2' })] });
    engine.failNextConnections(4);
    engine.queueConnections({ turns: [turn(1400)] });
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    await engine.playTurn();
    expect(errors(events)).toEqual([]);
    expect(events.filter((e) => e.type === 'resumed')).toHaveLength(2);
    await engine.end('user_hangup');
  });
});

describe('audio, injected text and end', () => {
  it('buffers user audio while resuming and flushes it to the new socket', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = new MockLiveEngine({ clock: new FixedClock('2026-12-03T00:00:00.000Z'), coreOptions: { backoff: () => gate } });
    engine.queueConnections({ turns: [turn(1200, { go_away: true, resume_handle: 'H1' })] }, { fail: true }, {});
    const handle = await engine.start(SESSION, await makeInstruction());
    handle.sendAudio(new Uint8Array(3200), 1);
    const playing = engine.playTurn(); // 첫 재연결 시도 실패 → 백오프 대기 중
    await Promise.resolve();
    await Promise.resolve();
    handle.sendAudio(new Uint8Array(3200), 2); // 재연결 중: 쌓아 둔다
    release();
    await playing;
    expect(engine.sockets[0]?.audio_frames).toBe(1);
    expect(engine.sockets.at(-1)?.audio_frames).toBe(1);
    const ended = await engine.end('user_hangup');
    expect(ended.usage.audio_in_sec).toBeCloseTo(0.2, 6); // 보낸 두 프레임(각 0.1초)
  });

  it('injectText goes to the current socket; end is idempotent and returns usage and cost', async () => {
    const { engine } = newEngine();
    engine.queueConnections({ turns: [] });
    const handle = await engine.start(SESSION, await makeInstruction());
    await handle.injectText({ kind: 'nudge', text: 'Are you still there?' });
    expect(engine.currentSocket?.texts).toContain('Are you still there?');
    await engine.playTurn(turn(1200, { audio_bytes: 48_000, output_tokens: 40 }));
    const first = await engine.end('limit_reached');
    const second = await engine.end('user_hangup');
    expect(second).toBe(first);
    expect(first.end_reason).toBe('limit_reached');
    expect(first.usage).toMatchObject({ prompt_tokens: 1200, output_tokens: 40, audio_out_sec: 1, resumes: 0 });
    expect(first.cost_usd).toBeGreaterThan(0);
    await expect(handle.injectText({ kind: 'wrap_up', text: 'Time is up.' })).rejects.toThrow('live_not_connected');
    expect(engine.currentSocket?.closed).toBe(true);
  });

  it('start can only run once per engine', async () => {
    const { engine } = newEngine();
    await engine.start(SESSION, await makeInstruction());
    await expect(engine.start(SESSION, await makeInstruction())).rejects.toThrow(/already started/);
  });
});

describe('cost across reconnect (engine level)', () => {
  it('usage and cost keep adding after a resume, and compression is counted', async () => {
    const { engine, events } = newEngine();
    engine.queueConnections(
      { turns: [turn(5000), turn(9000), turn(6000, { go_away: true, resume_handle: 'H1' })] }, // 9000 → 6000: 압축 1회
      { turns: [turn(6500)] },
    );
    await engine.start(SESSION, await makeInstruction());
    await engine.playTurn();
    await engine.playTurn();
    await engine.playTurn();
    const beforeResume = events.filter((e): e is Extract<LiveEvent, { type: 'usage' }> => e.type === 'usage').at(-1);
    expect(beforeResume).toMatchObject({ compressions: 1, peak_prompt: 9000 });
    await engine.playTurn();
    const ended = await engine.end('user_hangup');
    expect(ended.usage).toMatchObject({ resumes: 1, compressions: 1, peak_prompt: 9000, prompt_tokens: 5000 + 9000 + 6000 + 6500 });
    expect(ended.usage.output_tokens).toBe(80);
    expect(ended.cost_usd).toBeGreaterThan(0);
  });
});

describe('test harness registration', () => {
  it('createTestEnv registers the mock live engine and llm', async () => {
    const env = createTestEnv();
    expect(env.live).toBeInstanceOf(MockLiveEngine);
    expect(env.liveFactory()).not.toBe(env.live);
    await expect(env.llm.countTokens({ role: 'live', text: 'abcd' })).resolves.toBe(1);
    expect(env.llm.countTokensCalls).toHaveLength(1);
  });
});
