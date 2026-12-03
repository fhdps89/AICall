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

/**
 * SDK `live.connect`는 소켓이 열리고 `setupComplete`가 올 때까지 기다린다.
 * 그 두 Promise는 resolve만 하고 reject하지 않는다(@google/genai 2.24.0).
 * 핸드셰이크 실패나 setup 전 종료는 onerror·onclose로만 오므로, setup 전에는 그 콜백과 시간 제한으로 init을 거절한다.
 * 시간 제한은 [제안치] 15초다.
 */
export const LIVE_CONNECT_TIMEOUT_MS = 15_000;

class GeminiLiveSocket implements LiveSocket {
  private session: Session | null = null;
  private inited = false;
  private established = false;
  private abandoned = false;
  private rejectSetup: ((error: Error) => void) | null = null;

  constructor(
    private readonly ai: GeminiLiveClient,
    private readonly handlers: LiveSocketHandlers,
    private readonly connectTimeoutMs: number,
  ) {}

  async init(setup: LiveSetup): Promise<void> {
    if (this.inited) {
      throw new Error('GeminiLiveSocket.init called twice');
    }
    this.inited = true;

    const beforeSetupFailure = new Promise<never>((_resolve, reject) => {
      this.rejectSetup = reject;
    });
    // 성공한 연결 뒤에 시간 제한이 이 Promise를 거절해도 unhandled rejection이 되지 않게 한다.
    void beforeSetupFailure.catch(() => undefined);

    const timer = setTimeout(() => {
      this.failBeforeSetup('live connect timeout');
    }, this.connectTimeoutMs);

    // SDK의 live.connect가 setup 메시지를 소켓당 한 번 보낸다. 지시서는 systemInstruction으로만 간다.
    const connectPromise = this.ai.live.connect({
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
          if (this.abandoned) return;
          dispatchGeminiMessage(msg, this.handlers);
        },
        onerror: (err) => {
          const detail = err.message || 'live_ws_error';
          if (!this.established) {
            this.failBeforeSetup(detail);
            return;
          }
          if (this.abandoned) return;
          this.handlers.onError(detail);
        },
        onclose: () => {
          if (!this.established) {
            this.failBeforeSetup('live_ws_closed_before_setup');
            return;
          }
          if (this.abandoned) return;
          this.handlers.onClose();
        },
      },
    });

    try {
      const session = await Promise.race([connectPromise, beforeSetupFailure]);
      if (this.abandoned) {
        try {
          session.close();
        } catch {
          // 이미 닫힌 소켓
        }
        throw new Error('live socket closed before setup');
      }
      this.established = true;
      this.session = session;
    } catch (error) {
      this.abandoned = true;
      void connectPromise.then(
        (session) => {
          if (this.session === session) return;
          try {
            session.close();
          } catch {
            // 이미 닫힌 소켓
          }
        },
        () => undefined,
      );
      throw error;
    } finally {
      clearTimeout(timer);
      this.rejectSetup = null;
    }
  }

  private failBeforeSetup(detail: string): void {
    if (this.established || this.abandoned) return;
    this.abandoned = true;
    this.rejectSetup?.(new Error(detail));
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
    if (!this.established) {
      this.failBeforeSetup('live socket closed before setup');
    }
    const session = this.session;
    this.session = null;
    session?.close();
  }
}

export class GeminiLiveTransport implements LiveTransport {
  constructor(
    private readonly ai: GeminiLiveClient,
    private readonly connectTimeoutMs: number = LIVE_CONNECT_TIMEOUT_MS,
  ) {}

  connect(handlers: LiveSocketHandlers): LiveSocket {
    return new GeminiLiveSocket(this.ai, handlers, this.connectTimeoutMs);
  }
}

/** 재연결 시도 사이 대기(ms)[제안치]. 요청 안 짧은 대기 통로(`requestWait`)만 쓴다. */
export function reconnectBackoffMs(failedAttempts: number): number {
  return Math.min(250 * 2 ** (failedAttempts - 1), 2_000);
}

export interface GeminiLiveEngineOptions {
  ai: GeminiLiveClient;
  clock: Clock;
  /** setup 전 연결 시간 제한(ms). 기본 `LIVE_CONNECT_TIMEOUT_MS`. */
  connectTimeoutMs?: number;
}

/** 운영용 Live 엔진(Gemini Live). 통화 한 건당 하나를 만든다. 시험은 실제 호출 없이 모의 엔진을 쓴다. */
export function createGeminiLiveEngine(options: GeminiLiveEngineOptions): LiveEngine {
  return new LiveEngineCore({
    transport: new GeminiLiveTransport(options.ai, options.connectTimeoutMs ?? LIVE_CONNECT_TIMEOUT_MS),
    clock: options.clock,
    backoff: async (failedAttempts) => {
      await requestWait(reconnectBackoffMs(failedAttempts));
    },
  });
}
