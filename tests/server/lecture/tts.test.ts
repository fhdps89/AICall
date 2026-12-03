import { describe, expect, it } from 'vitest';
import { TtsError, synthesizeWithFlexFallback, type TtsTierCall } from '../../../server/adapters/tts.js';
import { GeminiTts, type GeminiTtsClient } from '../../../server/adapters/tts/geminiTts.js';
import { MockTts } from '../../../server/adapters/mock/mockTts.js';
import { TTS_FLEX_TIMEOUT_MS, TTS_SEGMENT_MAX_CHARS, TTS_SEGMENT_TIMEOUT_MS } from '../../../server/config/caps.js';
import { TTS_STYLE, SynthesisFailedError, segmentScript, synthesizeSegments } from '../../../server/modules/lecture/tts.js';

/** 이름표마다 손으로 끊는 시간 신호. */
function manualTimers() {
  const controllers = new Map<number, AbortController[]>();
  return {
    signalAfter: (ms: number): AbortSignal => {
      const controller = new AbortController();
      controllers.set(ms, [...(controllers.get(ms) ?? []), controller]);
      return controller.signal;
    },
    fire: (ms: number): void => {
      for (const controller of controllers.get(ms) ?? []) controller.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const pcm = (sec: number) => ({ pcm24k: new Uint8Array(Math.round(sec * 24_000) * 2), duration_sec: sec, cost_usd: 0.01 });
const OPTS = { flexTimeoutMs: TTS_FLEX_TIMEOUT_MS, segmentTimeoutMs: TTS_SEGMENT_TIMEOUT_MS };

describe('S4-1 TTS Flex → standard fallback (acceptance 6, lever 5)', () => {
  it('Flex with no answer in 20 s is abandoned and the same segment goes to standard immediately', async () => {
    const timers = manualTimers();
    const tiers: string[] = [];
    const call: TtsTierCall = (tier, signal) => {
      tiers.push(tier);
      if (tier === 'flex') return new Promise(() => undefined); // 응답 없음(신호도 무시)
      expect(signal.aborted).toBe(false);
      return Promise.resolve(pcm(3));
    };
    const pending = synthesizeWithFlexFallback(call, { ...OPTS, signalAfter: timers.signalAfter });
    await tick();
    expect(tiers).toEqual(['flex']);
    timers.fire(TTS_FLEX_TIMEOUT_MS);
    const result = await pending;
    expect(tiers).toEqual(['flex', 'standard']);
    expect(result.tier_used).toBe('standard');
  });

  it('Flex is tried exactly once; a Flex error also falls back at once', async () => {
    const tiers: string[] = [];
    const result = await synthesizeWithFlexFallback(
      (tier) => {
        tiers.push(tier);
        return tier === 'flex' ? Promise.reject(new Error('flex busy')) : Promise.resolve(pcm(2));
      },
      OPTS,
    );
    expect(tiers).toEqual(['flex', 'standard']);
    expect(result.tier_used).toBe('standard');
  });

  it('a Flex answer inside 20 s is used as is', async () => {
    const result = await synthesizeWithFlexFallback(() => Promise.resolve(pcm(2)), OPTS);
    expect(result.tier_used).toBe('flex');
  });

  it('the whole segment is bounded by 90 s: hitting it is STEP_TIMEOUT (transient)', async () => {
    const timers = manualTimers();
    const pending = synthesizeWithFlexFallback(() => new Promise(() => undefined), { ...OPTS, signalAfter: timers.signalAfter });
    timers.fire(TTS_FLEX_TIMEOUT_MS);
    await tick();
    timers.fire(TTS_SEGMENT_TIMEOUT_MS);
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TtsError);
    expect((error as TtsError).code).toBe('STEP_TIMEOUT');
    expect((error as TtsError).transient).toBe(true);
  });

  it('an SDK AbortError on standard maps to STEP_TIMEOUT; 429 to RATE_LIMITED; others are not transient', async () => {
    const run = (error: unknown): Promise<TtsError> =>
      synthesizeWithFlexFallback((tier) => (tier === 'flex' ? Promise.reject(new Error('x')) : Promise.reject(error)), OPTS).then(
        () => {
          throw new Error('expected a rejection');
        },
        (e: TtsError) => e,
      );
    expect((await run(Object.assign(new Error('a'), { name: 'AbortError' }))).code).toBe('STEP_TIMEOUT');
    expect((await run(Object.assign(new Error('q'), { status: 429 }))).code).toBe('RATE_LIMITED');
    const other = await run(new Error('400'));
    expect(other.code).toBe('TTS_FAILED');
    expect(other.transient).toBe(false);
  });

  it('GeminiTts sends FLEX then STANDARD with speechMetadata style only and the voice by speaker', async () => {
    const timers = manualTimers();
    interface SentRequest {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      config: { serviceTier: string; speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } };
    }
    const requests: SentRequest[] = [];
    const audio = Buffer.alloc(24_000 * 2).toString('base64');
    const client = {
      models: {
        generateContent: (req: SentRequest) => {
          requests.push(req);
          if (req.config.serviceTier === 'flex') return new Promise(() => undefined);
          return Promise.resolve({
            candidates: [{ content: { parts: [{ inlineData: { data: audio, mimeType: 'audio/L16;codec=pcm;rate=24000' } }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 100 },
          });
        },
      },
    } as unknown as GeminiTtsClient;
    const tts = new GeminiTts(client, { signalAfter: timers.signalAfter });
    const pending = tts.synthesize({ text: 'Good morning.', speechMetadata: { speaker: 'Partner', style: TTS_STYLE } }, OPTS);
    await tick();
    timers.fire(TTS_FLEX_TIMEOUT_MS);
    const result = await pending;
    expect(result).toMatchObject({ tier_used: 'standard', duration_sec: 1 });
    expect(requests.map((r) => r.config.serviceTier)).toEqual(['flex', 'standard']);
    expect(requests[1]?.contents[0]?.parts[0]).toEqual({ text: 'Good morning.', speechMetadata: { style: TTS_STYLE } });
    expect(requests[1]?.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Puck');
  });
});

describe('S4-1 segmentation: ≤600 chars, speech only, speaker/style via speechMetadata (forbidden: directions in the body)', () => {
  const script = [
    'Coach: 좋은 아침이에요.',
    'Coach: 지난 통화에서 틀린 표현이에요.',
    'Partner: Hi, how can I help you?',
    'Coach: I would like a window seat.',
    `Coach: ${'아주 긴 설명이에요. '.repeat(80)}`,
  ].join('\n');

  it('groups same-speaker runs and splits long lines under 600 chars', () => {
    const segments = segmentScript(script);
    expect(segments.every((segment) => Array.from(segment.text).length <= TTS_SEGMENT_MAX_CHARS)).toBe(true);
    expect(segments[0]).toMatchObject({ speaker: 'Coach', text: '좋은 아침이에요. 지난 통화에서 틀린 표현이에요.' });
    expect(segments[1]).toMatchObject({ speaker: 'Partner' });
    expect(segments.length).toBeGreaterThanOrEqual(5);
    expect(segments.some((segment) => /Coach:|Partner:|\[|\]/.test(segment.text))).toBe(false);
  });

  it('passes speaker and style only in speechMetadata', async () => {
    const tts = new MockTts();
    await synthesizeSegments(tts, segmentScript(script));
    for (const call of tts.calls) {
      expect(Object.keys(call.req.speechMetadata).sort()).toEqual(['speaker', 'style']);
      expect(call.req.speechMetadata.style).toBe(TTS_STYLE);
      expect(call.req.text).not.toContain(TTS_STYLE);
      expect(call.opts).toEqual(OPTS);
    }
  });

  it('a failure carries the seconds already synthesized', async () => {
    const tts = new MockTts({ beforeReturn: (call) => {
      if (call.index === 2) throw new TtsError('TTS_FAILED');
    } });
    const error = await synthesizeSegments(tts, segmentScript(script)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SynthesisFailedError);
    expect((error as SynthesisFailedError).synthesizedSec).toBeGreaterThan(0);
  });
});
