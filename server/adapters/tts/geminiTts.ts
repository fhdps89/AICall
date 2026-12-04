import { ServiceTier, type GoogleGenAI } from '@google/genai';
import { int16FromBytes, resamplePcm16 } from '../../lib/audio/resample.js';
import { PRICING_RATES, modelIdForRole } from '../models.js';
import { TTS_SAMPLE_RATE_HZ, TtsError, pcm24kDurationSec, synthesizeWithFlexFallback, type Tts, type TtsResult, type TtsSegmentRequest } from '../tts.js';

/** 시험에서 가짜로 갈아 끼울 수 있게 SDK의 쓰는 부분만 좁힌 모양. */
export type GeminiTtsClient = Pick<GoogleGenAI, 'models'>;

/** 화자 → 미리 만든 음성(현행 앱 `lecture.ts`의 Coach=Kore, Partner=Puck). 화자 이름은 대본 본문이 아니라 `speechMetadata.speaker`로만 온다. */
export const TTS_VOICES: Readonly<Record<string, string>> = { Coach: 'Kore', Partner: 'Puck' };
/** Flex 등급 단가 할인율([추정], 공개 안내 50%). */
export const TTS_FLEX_PRICE_RATIO = 0.5;

/** WAV 머리가 있으면 data 청크만 꺼내고, 표본 추출률을 돌려준다. 없으면 mime의 rate=, 기본 24kHz. */
export function decodeInlineAudio(base64: string, mimeType: string): { pcm: Uint8Array; rate: number } {
  let buf: Buffer<ArrayBufferLike> = Buffer.from(base64, 'base64');
  const rateMatch = /rate=(\d+)/i.exec(mimeType);
  let rate = rateMatch ? Number.parseInt(rateMatch[1] as string, 10) : TTS_SAMPLE_RATE_HZ;
  if (/wav/i.test(mimeType) || buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    if (buf.length < 44) throw new TtsError('NO_AUDIO', 'wav header too short');
    rate = buf.readUInt32LE(24);
    let offset = 12;
    let data: Buffer<ArrayBufferLike> | null = null;
    while (offset + 8 <= buf.length) {
      const id = buf.subarray(offset, offset + 4).toString('ascii');
      const size = buf.readUInt32LE(offset + 4);
      if (id === 'data') {
        data = buf.subarray(offset + 8, offset + 8 + size);
        break;
      }
      offset += 8 + size + (size % 2);
    }
    if (data === null) throw new TtsError('NO_AUDIO', 'wav has no data chunk');
    buf = data;
  }
  return { pcm: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), rate };
}

/**
 * Gemini TTS(역할 `tts`, 모델 이름은 `models.ts`만 안다). 조각마다 Flex 20초 1회 → 일반 등급 대체(레버 5).
 * 스타일은 `speechMetadata.style`, 화자는 `speechMetadata.speaker`로 음성을 고른다(본문에 지시문을 넣지 않는다).
 * 실호출은 시험에서 하지 않는다.
 */
export class GeminiTts implements Tts {
  constructor(
    private readonly ai: GeminiTtsClient,
    /** 시험용: 시간 신호를 손으로 끊는다(기본 `AbortSignal.timeout`). */
    private readonly options: { signalAfter?: (ms: number) => AbortSignal } = {},
  ) {}

  async synthesize(req: TtsSegmentRequest, opts: { flexTimeoutMs: number; segmentTimeoutMs: number }): Promise<TtsResult> {
    const speaker = req.speechMetadata.speaker ?? 'Coach';
    const voiceName = TTS_VOICES[speaker] ?? (TTS_VOICES.Coach as string);
    const style = req.speechMetadata.style;
    return synthesizeWithFlexFallback(async (tier, signal) => {
      const response = await this.ai.models.generateContent({
        model: modelIdForRole('tts'),
        contents: [{ role: 'user', parts: [{ text: req.text, ...(style ? { speechMetadata: { style } } : {}) }] }],
        config: {
          abortSignal: signal,
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
          serviceTier: tier === 'flex' ? ServiceTier.FLEX : ServiceTier.STANDARD,
        },
      });
      const part = response.candidates?.[0]?.content?.parts?.find((candidate) => candidate.inlineData?.data);
      const data = part?.inlineData?.data;
      if (!data) throw new TtsError('NO_AUDIO', 'tts response had no audio');
      const decoded = decodeInlineAudio(data, part?.inlineData?.mimeType ?? '');
      const pcm =
        decoded.rate === TTS_SAMPLE_RATE_HZ
          ? decoded.pcm
          : (() => {
              const resampled = resamplePcm16(int16FromBytes(decoded.pcm), decoded.rate, TTS_SAMPLE_RATE_HZ);
              return new Uint8Array(resampled.buffer, resampled.byteOffset, resampled.byteLength);
            })();
      const usage = response.usageMetadata;
      const inTokens = usage?.promptTokenCount ?? 0;
      const outTokens = usage?.candidatesTokenCount ?? 0;
      const full = (inTokens * PRICING_RATES.ttsInPer1M + outTokens * PRICING_RATES.ttsOutAudioPer1M) / 1_000_000;
      return { pcm24k: pcm, duration_sec: pcm24kDurationSec(pcm.byteLength), cost_usd: tier === 'flex' ? full * TTS_FLEX_PRICE_RATIO : full };
    }, { ...opts, ...(this.options.signalAfter ? { signalAfter: this.options.signalAfter } : {}) });
  }
}
