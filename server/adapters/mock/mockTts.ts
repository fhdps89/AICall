import { TTS_CHARS_PER_SEC } from '../../config/caps.js';
import { TTS_SAMPLE_RATE_HZ, type Tts, type TtsResult, type TtsSegmentRequest } from '../tts.js';

export interface MockTtsCall {
  req: TtsSegmentRequest;
  opts: { flexTimeoutMs: number; segmentTimeoutMs: number };
  /** 이 모의가 받은 호출의 0부터 센 순번. */
  index: number;
}

export interface MockTtsOptions {
  /** 조각 길이(초). 기본은 글자 수 / `TTS_CHARS_PER_SEC`(서버의 대본 기반 예상과 같은 식). */
  durationFor?: (call: MockTtsCall) => number;
  /** 던지면 그 조각 실패(일시 실패를 흉내 낼 때 `TtsError('STEP_TIMEOUT')`). */
  beforeReturn?: (call: MockTtsCall) => void | Promise<void>;
  tier?: 'flex' | 'standard';
  costPerSecUsd?: number;
}

/** 네트워크를 쓰지 않는 모의 Tts. 낮은 사인파 PCM(24kHz 모노)을 돌려준다. `calls`에 입력이 남는다. */
export class MockTts implements Tts {
  readonly calls: MockTtsCall[] = [];
  private options: MockTtsOptions;

  constructor(options: MockTtsOptions = {}) {
    this.options = options;
  }

  configure(options: MockTtsOptions): void {
    this.options = options;
  }

  /** 지금 설정(일부만 바꿀 때 펼쳐 쓴다). */
  get settings(): MockTtsOptions {
    return { ...this.options };
  }

  /** 지금까지 돌려준 합성 초 합계(실패한 호출 제외). */
  synthesizedSec = 0;

  async synthesize(req: TtsSegmentRequest, opts: { flexTimeoutMs: number; segmentTimeoutMs: number }): Promise<TtsResult> {
    const call: MockTtsCall = { req: { text: req.text, speechMetadata: { ...req.speechMetadata } }, opts: { ...opts }, index: this.calls.length };
    this.calls.push(call);
    const seconds = this.options.durationFor ? this.options.durationFor(call) : Array.from(req.text).length / TTS_CHARS_PER_SEC;
    await this.options.beforeReturn?.(call);
    const samples = Math.max(0, Math.round(seconds * TTS_SAMPLE_RATE_HZ));
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i += 1) pcm[i] = Math.round(1500 * Math.sin((2 * Math.PI * 220 * i) / TTS_SAMPLE_RATE_HZ));
    const duration = samples / TTS_SAMPLE_RATE_HZ;
    this.synthesizedSec += duration;
    return {
      pcm24k: new Uint8Array(pcm.buffer),
      duration_sec: duration,
      tier_used: this.options.tier ?? 'flex',
      cost_usd: duration * (this.options.costPerSecUsd ?? 0.0001),
    };
  }
}
