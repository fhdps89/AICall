import { silencesFromWords, type Stt, type VerbatimResult, type VerbatimWord } from '../stt.js';

export interface MockSttCall {
  /** 어댑터가 받은 사용자 PCM 사본(AI 프레임이 섞였는지 시험이 바이트로 확인한다). */
  pcm16k: Buffer;
}

export interface MockSttOptions {
  /** 결과를 직접 정한다. 던지면 STT 실패. 없으면 PCM 1초마다 단어 하나(`word1`…)를 돌려준다. */
  script?: (call: MockSttCall) => VerbatimResult | Promise<VerbatimResult>;
  costUsd?: number;
  /** 호출이 시작될 때 부른다(시험이 시계를 앞당기는 용도). */
  onCall?: () => void | Promise<void>;
}

/** 네트워크를 쓰지 않는 모의 Stt. `calls`에 입력이 남는다. */
export class MockStt implements Stt {
  readonly calls: MockSttCall[] = [];
  private options: MockSttOptions;

  constructor(options: MockSttOptions = {}) {
    this.options = options;
  }

  configure(options: MockSttOptions): void {
    this.options = options;
  }

  async transcribeVerbatim(audio: { pcm16k: Uint8Array } | { mp3Path: string }): Promise<VerbatimResult> {
    if (!('pcm16k' in audio)) {
      throw new Error('MockStt accepts pcm16k only');
    }
    const call: MockSttCall = { pcm16k: Buffer.from(audio.pcm16k) };
    this.calls.push(call);
    await this.options.onCall?.();
    if (this.options.script) return this.options.script(call);
    const seconds = Math.floor(call.pcm16k.length / 2 / 16_000);
    const words: VerbatimWord[] = [];
    for (let i = 0; i < seconds; i += 1) {
      words.push({ text: `word${i + 1}`, start_ms: i * 1000, end_ms: i * 1000 + 600 });
    }
    return { words, silences: silencesFromWords(words), text: words.map((word) => word.text).join(' '), cost_usd: this.options.costUsd ?? 0.001 };
  }
}
