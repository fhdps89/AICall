import type { GoogleGenAI } from '@google/genai';
import { MODEL_IDS, PRICING_RATES } from '../models.js';
import { silencesFromWords, type Stt, type VerbatimResult, type VerbatimWord } from '../stt.js';

/** 시험에서 가짜로 갈아 끼울 수 있게 SDK의 쓰는 부분만 좁힌 모양. */
export type GeminiTranscribeClient = Pick<GoogleGenAI, 'models'>;

export const STT_TIMEOUT_MS = 100_000;

export class SttError extends Error {
  readonly code = 'STT_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'SttError';
  }
}

const VERBATIM_PROMPT = [
  'Transcribe the audio exactly as spoken (verbatim). Do not correct grammar, do not translate, do not remove false starts,',
  'repetitions, fillers, Korean words mixed into English, or incomplete sentences. Keep the language that was actually spoken.',
  'Return JSON only: {"words":[{"text":string,"start_ms":integer,"end_ms":integer}]} with one entry per spoken word in order,',
  'timestamps in milliseconds from the start of the audio. If nothing intelligible was spoken return {"words":[]}.',
].join(' ');

/** 16-bit 모노 PCM에 WAV 머리를 붙인다(전달 자산 `wavFromPcm`과 같은 구조). */
export function wavFromPcm(pcm: Uint8Array, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}

function parseWords(raw: string): VerbatimWord[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new SttError('transcribe response was not JSON');
  }
  const list = (value as { words?: unknown } | null)?.words;
  if (!Array.isArray(list)) throw new SttError('transcribe response had no words array');
  const words: VerbatimWord[] = [];
  for (const entry of list) {
    const item = entry as Partial<VerbatimWord> | null;
    if (
      item === null ||
      typeof item.text !== 'string' ||
      typeof item.start_ms !== 'number' ||
      typeof item.end_ms !== 'number' ||
      !Number.isFinite(item.start_ms) ||
      !Number.isFinite(item.end_ms)
    ) {
      throw new SttError('transcribe word entry was malformed');
    }
    const text = item.text.trim();
    if (text === '') continue;
    words.push({ text, start_ms: Math.max(0, Math.round(item.start_ms)), end_ms: Math.max(0, Math.round(item.end_ms)) });
  }
  return words.sort((a, b) => a.start_ms - b.start_ms);
}

/**
 * 운영 VERBATIM STT. 사용자 PCM(16kHz)만 한 번 보낸다. 오디오·전사 본문은 로그에 남기지 않는다(오류는 종류만).
 * `mp3Path` 입력은 이 단계에서 쓰지 않는다(섞인 녹음은 AI 목소리가 들어 있어 STT 입력이 될 수 없다).
 */
export class GeminiStt implements Stt {
  constructor(
    private readonly ai: GeminiTranscribeClient,
    private readonly timeoutMs: number = STT_TIMEOUT_MS,
  ) {}

  async transcribeVerbatim(audio: { pcm16k: Uint8Array } | { mp3Path: string }): Promise<VerbatimResult> {
    if (!('pcm16k' in audio)) {
      throw new SttError('mp3Path input is not supported');
    }
    if (audio.pcm16k.length < 2) {
      return { words: [], silences: [], text: '', cost_usd: 0 };
    }
    const wav = wavFromPcm(audio.pcm16k, 16_000);
    let response;
    try {
      response = await this.ai.models.generateContent({
        model: MODEL_IDS.stt,
        contents: [
          {
            role: 'user',
            parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }, { text: VERBATIM_PROMPT }],
          },
        ],
        config: { responseMimeType: 'application/json', temperature: 0, abortSignal: AbortSignal.timeout(this.timeoutMs) },
      });
    } catch (error) {
      throw new SttError(`transcribe request failed: ${error instanceof Error ? error.name : 'unknown'}`);
    }
    const words = parseWords(response.text ?? '');
    const usage = response.usageMetadata;
    const inTokens = usage?.promptTokenCount ?? 0;
    const outTokens = usage?.candidatesTokenCount ?? 0;
    const cost = (inTokens * PRICING_RATES.sttInAudioPer1M + outTokens * PRICING_RATES.sttOutTextPer1M) / 1_000_000;
    return { words, silences: silencesFromWords(words), text: words.map((word) => word.text).join(' '), cost_usd: cost };
  }
}
