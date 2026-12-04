import type { LiveServerMessage, Session } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import { GeminiLlm } from '../../../server/adapters/llm/gemini.js';
import { createGeminiLiveEngine, dispatchGeminiMessage, reconnectBackoffMs, type GeminiLiveClient } from '../../../server/adapters/live/geminiLive.js';
import type { LiveSocketHandlers } from '../../../server/adapters/live/liveCore.js';
import type { BuiltInstruction, LiveEvent } from '../../../server/adapters/liveEngine.js';
import { MODEL_IDS, PRICING_RATES, modelIdForRole } from '../../../server/adapters/models.js';

// 실제 Gemini를 호출하지 않는다. SDK의 live.connect·models.countTokens만 가짜로 갈아 끼운다.
interface FakeConnect {
  params: Parameters<GeminiLiveClient['live']['connect']>[0];
  session: { sendRealtimeInput: unknown[]; sendClientContent: unknown[]; closed: boolean };
}

function fakeAi(): { ai: GeminiLiveClient; connects: FakeConnect[] } {
  const connects: FakeConnect[] = [];
  const ai = {
    live: {
      connect: (params: FakeConnect['params']) => {
        const state = { sendRealtimeInput: [] as unknown[], sendClientContent: [] as unknown[], closed: false };
        connects.push({ params, session: state });
        const session = {
          sendRealtimeInput: (x: unknown) => state.sendRealtimeInput.push(x),
          sendClientContent: (x: unknown) => state.sendClientContent.push(x),
          close: () => {
            state.closed = true;
          },
        } as unknown as Session;
        return Promise.resolve(session);
      },
    },
  } as unknown as GeminiLiveClient;
  return { ai, connects };
}

const message = (m: Record<string, unknown>): LiveServerMessage => m as unknown as LiveServerMessage;
const instruction: BuiltInstruction = { text: 'INSTRUCTION TEXT', hash: 'h', tokens: 100, kickoff_text: 'Start the call now.' };
const SESSION = { call_id: '01J00000000000000000000000', account_kind: 'test', curriculum_id: 'us_travel' } as const;

describe('createGeminiLiveEngine (fake SDK client)', () => {
  it('sends setup once per socket with the instruction as systemInstruction and resumes with the handle at a turn boundary', async () => {
    const { ai, connects } = fakeAi();
    const engine = createGeminiLiveEngine({ ai, clock: new FixedClock('2026-12-03T00:00:00.000Z') });
    const events: LiveEvent[] = [];
    engine.onEvent((e) => events.push(e));
    await engine.start(SESSION, instruction);

    expect(connects).toHaveLength(1);
    expect(connects[0]?.params.model).toBe(modelIdForRole('live'));
    expect(connects[0]?.params.config?.systemInstruction).toBe('INSTRUCTION TEXT');
    expect(connects[0]?.params.config?.sessionResumption).toEqual({});
    expect(connects[0]?.params.config?.contextWindowCompression).toEqual({ triggerTokens: '12000', slidingWindow: { targetTokens: '6000' } });
    expect(connects[0]?.session.sendClientContent).toEqual([{ turns: [{ role: 'user', parts: [{ text: 'Start the call now.' }] }], turnComplete: true }]);

    const first = connects[0]?.params.callbacks;
    first?.onmessage(message({ sessionResumptionUpdate: { resumable: true, newHandle: 'HANDLE-1' } }));
    first?.onmessage(message({ goAway: { timeLeft: '30s' } }));
    first?.onmessage(message({ usageMetadata: { promptTokenCount: 950, responseTokenCount: 10, totalTokenCount: 960 } }));
    expect(connects).toHaveLength(1); // 턴 도중에는 재개하지 않는다
    first?.onmessage(message({ serverContent: { outputTranscription: { text: 'Welcome!' }, turnComplete: true } }));
    await (engine as unknown as { settled(): Promise<void> }).settled();

    expect(connects).toHaveLength(2);
    expect(connects[0]?.session.closed).toBe(true);
    expect(connects[1]?.params.config?.sessionResumption).toEqual({ handle: 'HANDLE-1' });
    expect(connects[1]?.params.config?.systemInstruction).toBe('INSTRUCTION TEXT'); // 소켓마다 setup 1회
    expect(connects[1]?.session.sendClientContent).toEqual([]); // 킥오프는 재개 소켓에 다시 보내지 않는다
    expect(events.map((e) => e.type)).toEqual(['usage', 'live_transcript', 'turn_complete', 'resumed']);
    const ended = await engine.end('user_hangup');
    expect(ended.usage.resumes).toBe(1);
  });

  it('forwards user audio as 16kHz PCM base64 realtime input', async () => {
    const { ai, connects } = fakeAi();
    const engine = createGeminiLiveEngine({ ai, clock: new FixedClock(0) });
    const handle = await engine.start(SESSION, instruction);
    handle.sendAudio(new Uint8Array([1, 2, 3, 4]), 1);
    expect(connects[0]?.session.sendRealtimeInput).toEqual([{ audio: { data: 'AQIDBA==', mimeType: 'audio/pcm;rate=16000' } }]);
    await engine.end('user_hangup');
  });
});

describe('dispatchGeminiMessage', () => {
  function recorder(): { calls: string[]; handlers: LiveSocketHandlers } {
    const calls: string[] = [];
    return {
      calls,
      handlers: {
        onResumeHandle: (h) => calls.push(`handle:${h}`),
        onGoAway: () => calls.push('goAway'),
        onUsage: () => calls.push('usage'),
        onAudio: (pcm) => calls.push(`audio:${pcm.byteLength}`),
        onTranscript: (speaker, text) => calls.push(`${speaker}:${text}`),
        onTurnComplete: () => calls.push('turnComplete'),
        onClose: () => calls.push('close'),
        onError: (d) => calls.push(`error:${d}`),
      },
    };
  }

  it('maps in a fixed order and ignores non-resumable handles', () => {
    const { calls, handlers } = recorder();
    dispatchGeminiMessage(
      message({
        sessionResumptionUpdate: { resumable: true, newHandle: 'H' },
        goAway: {},
        usageMetadata: { promptTokenCount: 1 },
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: 'AQID' } }] },
          inputTranscription: { text: 'hi' },
          outputTranscription: { text: 'hello' },
          turnComplete: true,
        },
      }),
      handlers,
    );
    expect(calls).toEqual(['handle:H', 'goAway', 'usage', 'audio:3', 'user:hi', 'ai:hello', 'turnComplete']);
    const none = recorder();
    dispatchGeminiMessage(message({ sessionResumptionUpdate: { resumable: false, newHandle: '' }, serverContent: { interrupted: true } }), none.handlers);
    expect(none.calls).toEqual([]); // interrupted만으로는 턴 끝이 아니다(뒤따르는 turnComplete가 끝낸다)
  });
});

describe('reconnectBackoffMs', () => {
  it('grows and is capped', () => {
    expect([1, 2, 3, 4, 5].map(reconnectBackoffMs)).toEqual([250, 500, 1000, 2000, 2000]);
  });
});

describe('GeminiLlm (countTokens S2-1, generateJson S3-2, chatWithTools S5b-1)', () => {
  it('counts tokens with the countTokens-capable text model and rejects unusable answers', async () => {
    const calls: unknown[] = [];
    const llm = new GeminiLlm({
      models: {
        countTokens: (params: unknown) => {
          calls.push(params);
          return Promise.resolve({ totalTokens: 321 });
        },
      },
    } as never);
    await expect(llm.countTokens({ role: 'live', text: 'hello' })).resolves.toBe(321);
    expect(calls).toEqual([{ model: MODEL_IDS.text, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }]);

    const broken = new GeminiLlm({ models: { countTokens: () => Promise.resolve({}) } } as never);
    await expect(broken.countTokens({ role: 'live', text: 'x' })).rejects.toThrow(/totalTokens/);
  });

  it('chatWithTools (S5b-1) declares only the requested tools, replays read-tool results, filters unknown calls and prices tokens', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const llm = new GeminiLlm({
      models: {
        generateContent: async (req: Record<string, unknown>) => {
          requests.push(req);
          return {
            text: '',
            functionCalls: [
              { name: 'propose_progress_adjust', args: { intent: 'pull_forward', days: 2 } },
              { name: 'write_plan', args: {} },
            ],
            usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 0 },
          };
        },
      },
    } as never);
    const out = await llm.chatWithTools({
      role: 'coach',
      system: 'SYS',
      messages: [{ role: 'user', text: '2과 당겨줘' }],
      tools: ['propose_plan_change', 'propose_progress_adjust', 'get_progress', 'get_mistake_stats'],
      toolResults: [{ name: 'get_progress', args: {}, result: { next_lesson_number: 1 } }],
    });
    expect(out.toolCalls).toEqual([{ name: 'propose_progress_adjust', args: { intent: 'pull_forward', days: 2 } }]);
    expect(out.cost_usd).toBeGreaterThan(0);
    const req = requests[0] as { config: { systemInstruction: string; tools: Array<{ functionDeclarations: Array<{ name: string }> }> }; contents: unknown[] };
    expect(req.config.systemInstruction).toBe('SYS');
    expect(req.config.tools[0]?.functionDeclarations.map((d) => d.name)).toEqual([
      'propose_plan_change', 'propose_progress_adjust', 'get_progress', 'get_mistake_stats',
    ]);
    expect(req.contents).toHaveLength(3);

    const failing = new GeminiLlm({ models: { generateContent: () => Promise.reject(new Error('secret prompt')) } } as never);
    await expect(failing.chatWithTools({ role: 'coach', messages: [], tools: [] })).rejects.toThrow(/chatWithTools request failed: Error$/);
  });

  it('generateJson (S3-2) asks the role model for JSON, prices text tokens, and rejects non-JSON', async () => {
    const requests: Array<{ model: string; config?: { responseMimeType?: string } }> = [];
    const ok = new GeminiLlm({
      models: {
        generateContent: async (req: { model: string; config?: { responseMimeType?: string } }) => {
          requests.push(req);
          return { text: '{"items":[]}', usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 1_000_000 } };
        },
      },
    } as never);
    const result = await ok.generateJson<{ items: unknown[] }>({ role: 'review', prompt: 'p', schema: {}, timeoutMs: 1000 });
    expect(result.data).toEqual({ items: [] });
    expect(result.cost_usd).toBeCloseTo(PRICING_RATES.textInPer1M + PRICING_RATES.textOutPer1M);
    expect(requests[0]?.model).toBe(modelIdForRole('review'));
    expect(requests[0]?.config?.responseMimeType).toBe('application/json');

    const bad = new GeminiLlm({ models: { generateContent: async () => ({ text: 'not json' }) } } as never);
    await expect(bad.generateJson({ role: 'review', prompt: 'p', schema: {}, timeoutMs: 1000 })).rejects.toThrow(/not JSON/);
  });
});

describe('models SSOT', () => {
  it('has a model id for every role and the ported price table', () => {
    for (const role of ['live', 'review', 'lecture_script', 'lecture_quiz', 'coach', 'stt', 'tts'] as const) {
      expect(modelIdForRole(role).length).toBeGreaterThan(0);
    }
    expect(PRICING_RATES.liveInAudioPer1M).toBe(3);
    expect(PRICING_RATES.liveOutAudioPer1M).toBe(12);
  });
});

describe('Gemini Live connect that never finishes setup', () => {
  it('rejects start when the socket closes before setup, and end returns', async () => {
    const ai = {
      live: {
        connect: (params: FakeConnect['params']) => {
          queueMicrotask(() => {
            params.callbacks?.onclose?.({} as never);
          });
          return new Promise<Session>(() => undefined);
        },
      },
    } as unknown as GeminiLiveClient;
    const engine = createGeminiLiveEngine({ ai, clock: new FixedClock(0), connectTimeoutMs: 5_000 });
    await expect(engine.start(SESSION, instruction)).rejects.toThrow(/live connect failed: live_ws_closed_before_setup/);
    const ended = await engine.end('network_drop');
    expect(ended.end_reason).toBe('network_drop');
  });

  it('rejects start when setup never arrives before the connect timeout', async () => {
    const ai = {
      live: {
        connect: () => new Promise<Session>(() => undefined),
      },
    } as unknown as GeminiLiveClient;
    const engine = createGeminiLiveEngine({ ai, clock: new FixedClock(0), connectTimeoutMs: 30 });
    await expect(engine.start(SESSION, instruction)).rejects.toThrow(/live connect timeout/);
    const ended = await engine.end('network_drop');
    expect(ended.end_reason).toBe('network_drop');
  });

  it('counts setup-before-close reconnects and stops at reconnect_exhausted', async () => {
    let connectCount = 0;
    const callbacks: Array<NonNullable<FakeConnect['params']['callbacks']>> = [];
    const ai = {
      live: {
        connect: (params: FakeConnect['params']) => {
          connectCount += 1;
          if (params.callbacks) callbacks.push(params.callbacks);
          if (connectCount === 1) {
            const session = {
              sendRealtimeInput: () => undefined,
              sendClientContent: () => undefined,
              close: () => undefined,
            } as unknown as Session;
            return Promise.resolve(session);
          }
          queueMicrotask(() => {
            params.callbacks?.onclose?.({} as never);
          });
          return new Promise<Session>(() => undefined);
        },
      },
    } as unknown as GeminiLiveClient;
    const engine = createGeminiLiveEngine({ ai, clock: new FixedClock(0), connectTimeoutMs: 5_000 });
    const events: LiveEvent[] = [];
    engine.onEvent((e) => events.push(e));
    await engine.start(SESSION, instruction);
    callbacks[0]?.onmessage?.(message({ sessionResumptionUpdate: { resumable: true, newHandle: 'HANDLE-1' } }));
    callbacks[0]?.onclose?.({} as never);
    await (engine as unknown as { settled(): Promise<void> }).settled();
    expect(events.filter((e) => e.type === 'error')).toEqual([
      { type: 'error', code: 'reconnect_exhausted', detail: expect.stringContaining('failures=5') },
    ]);
    expect(connectCount).toBe(1 + 5);
    const ended = await engine.end('network_drop');
    expect(ended.end_reason).toBe('reconnect_exhausted');
  }, 15_000);
});
