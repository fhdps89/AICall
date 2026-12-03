import { Modality, type GoogleGenAI, type LiveServerMessage, type Session } from '@google/genai';
import { requestWait } from '../../lib/requestTimeout.js';
import type { Clock } from '../clock.js';
import type { LiveEngine } from '../liveEngine.js';
import { modelIdForRole } from '../models.js';
import {
  LiveEngineCore,
  type LiveSetup,
  type LiveSocket,
  type LiveSocketHandlers,
  type LiveTransport,
} from './liveCore.js';

/** 시험에서 가짜로 갈아 끼울 수 있게 SDK의 쓰는 부분만 좁힌 모양. */
export type GeminiLiveClient = Pick<GoogleGenAI, 'live'>;

/** Gemini Live 서버 메시지를 코어 콜백으로 옮긴다. 순서: resume handle → goAway → usage → 오디오·자막 → turnComplete. */
export function dispatchGeminiMessage(msg: LiveServerMessage, handlers: LiveSocketHandlers): void {
  const update = msg.sessionResumptionUpdate;
  if (update?.resumable && update.newHandle) {
    handlers.onResumeHandle(update.newHandle);
  }
  if (msg.goAway) {
    handlers.onGoAway();
  }
  if (msg.usageMetadata) {
    handlers.onUsage(msg.usageMetadata);
  }
  const content = msg.serverContent;
  for (const part of content?.modelTurn?.parts ?? []) {
    if (part.inlineData?.data) {
      handlers.onAudio(new Uint8Array(Buffer.from(part.inlineData.data, 'base64')));
    }
  }
  if (content?.inputTranscription?.text) {
    handlers.onTranscript('user', content.inputTranscription.text);
  }
  if (content?.outputTranscription?.text) {
    handlers.onTranscript('ai', content.outputTranscription.text);
  }
  // interrupted 뒤에도 turnComplete가 따라오므로 turnComplete만 턴 끝으로 본다.
  if (content?.turnComplete) {
    handlers.onTurnComplete();
  }
}

class GeminiLiveSocket implements LiveSocket {
  private session: Session | null = null;
  private inited = false;

  constructor(
    private readonly ai: GeminiLiveClient,
    private readonly handlers: LiveSocketHandlers,
  ) {}

  async init(setup: LiveSetup): Promise<void> {
    if (this.inited) {
      throw new Error('GeminiLiveSocket.init called twice');
    }
    this.inited = true;
    // SDK의 live.connect가 setup 메시지를 소켓당 한 번 보낸다. 지시서는 systemInstruction으로만 간다.
    this.session = await this.ai.live.connect({
      model: modelIdForRole('live'),
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction: setup.instruction_text,
        sessionResumption: setup.resume_handle ? { handle: setup.resume_handle } : {},
        contextWindowCompression: {
          triggerTokens: String(setup.compression.trigger_tokens),
          slidingWindow: { targetTokens: String(setup.compression.target_tokens) },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
      callbacks: {
        onmessage: (msg) => {
          dispatchGeminiMessage(msg, this.handlers);
        },
        onerror: (err) => {
          this.handlers.onError(err.message || 'live_ws_error');
        },
        onclose: () => {
          this.handlers.onClose();
        },
      },
    });
  }

  sendAudio(pcm16k: Uint8Array): void {
    this.session?.sendRealtimeInput({
      audio: { data: Buffer.from(pcm16k).toString('base64'), mimeType: 'audio/pcm;rate=16000' },
    });
  }

  sendText(text: string): void {
    this.session?.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
  }

  close(): void {
    const session = this.session;
    this.session = null;
    session?.close();
  }
}

export class GeminiLiveTransport implements LiveTransport {
  constructor(private readonly ai: GeminiLiveClient) {}

  connect(handlers: LiveSocketHandlers): LiveSocket {
    return new GeminiLiveSocket(this.ai, handlers);
  }
}

/** 재연결 시도 사이 대기(ms)[제안치]. 요청 안 짧은 대기 통로(`requestWait`)만 쓴다. */
export function reconnectBackoffMs(failedAttempts: number): number {
  return Math.min(250 * 2 ** (failedAttempts - 1), 2_000);
}

export interface GeminiLiveEngineOptions {
  ai: GeminiLiveClient;
  clock: Clock;
}

/** 운영용 Live 엔진(Gemini Live). 통화 한 건당 하나를 만든다. 시험은 실제 호출 없이 모의 엔진을 쓴다. */
export function createGeminiLiveEngine(options: GeminiLiveEngineOptions): LiveEngine {
  return new LiveEngineCore({
    transport: new GeminiLiveTransport(options.ai),
    clock: options.clock,
    backoff: async (failedAttempts) => {
      await requestWait(reconnectBackoffMs(failedAttempts));
    },
  });
}
