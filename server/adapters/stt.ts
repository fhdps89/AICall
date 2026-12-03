// §3.4 Stt 인터페이스. VERBATIM 전사: 문법을 고치거나 한국어·말 막힘을 지우지 않고 들린 그대로, 단어 타임스탬프와 침묵 구간을 함께 돌려준다.
export interface VerbatimWord {
  text: string;
  start_ms: number;
  end_ms: number;
}

export interface VerbatimResult {
  words: VerbatimWord[];
  silences: Array<{ start_ms: number; end_ms: number }>;
  text: string;
  cost_usd: number;
}

export interface Stt {
  transcribeVerbatim(audio: { pcm16k: Uint8Array } | { mp3Path: string }): Promise<VerbatimResult>;
}

/** 이 길이 이상 단어 사이가 비면 침묵 구간으로 본다. */
export const SILENCE_MIN_MS = 700;

/** 단어 사이 틈에서 침묵 구간을 뽑는다(서버가 결정론적으로 계산하므로 모델이 지어내지 않는다). */
export function silencesFromWords(words: readonly VerbatimWord[]): Array<{ start_ms: number; end_ms: number }> {
  const silences: Array<{ start_ms: number; end_ms: number }> = [];
  for (let i = 1; i < words.length; i += 1) {
    const previous = words[i - 1] as VerbatimWord;
    const current = words[i] as VerbatimWord;
    if (current.start_ms - previous.end_ms >= SILENCE_MIN_MS) {
      silences.push({ start_ms: previous.end_ms, end_ms: current.start_ms });
    }
  }
  return silences;
}
