import type { EndReason } from '../../../shared/types/entities.js';
import { checkInstructionReceipt, type ReceiptPhase } from '../../domain/instructionReceipt.js';
import { createLiveCostTracker, promptTokenCountOf, type LiveCostTracker, type LiveRates } from '../../domain/liveCost.js';
import type { Clock } from '../clock.js';
import type {
  BuiltInstruction,
  LiveEngine,
  LiveEvent,
  LiveSessionInfo,
  LiveStreamHandle,
  LiveUsageTotal,
} from '../liveEngine.js';
import { PRICING_RATES } from '../models.js';

/**
 * Live 엔진 정책 코어. 실제 어댑터(`geminiLive.ts`)와 모의(`mockLiveEngine.ts`)가 같은 코어를 쓰고,
 * 서로 다른 것은 `LiveTransport`(소켓 연결)뿐이다. 그래서 모의 어댑터 시험이 실제 재개·수신 검증 정책을 그대로 지킨다.
 *
 * 정책:
 * - 소켓 하나에 `init(setup)`을 정확히 한 번 보낸다(지시서는 이 setup의 systemInstruction으로만 간다).
 * - 첫 연결의 첫 턴 끝에서 수신 검증(`promptTokenCount >= 0.9 * instruction_tokens`). 실패하면 재시도 없이 `instruction_missing`.
 * - `goAway`는 턴 경계(진행 중인 턴이 끝난 뒤, 턴이 없으면 즉시)에서 resume_handle로 재연결한다.
 * - 재연결 시도가 연속 5회 실패하면 `reconnect_exhausted`. 4회 실패 뒤 성공은 정상이다. 성공하면 카운트를 0으로 되돌린다.
 * - 재연결 첫 턴도 같은 수신 검증을 한다. 실패하면 한 번 더 재연결하고, 그 첫 턴도 실패하면 `instruction_missing`.
 * - 원가는 통화 하나의 트래커가 재연결을 넘어 이어서 쌓는다.
 */

/** 재연결 시도 연속 실패 상한. */
export const MAX_CONSECUTIVE_RECONNECT_FAILURES = 5;
/** 재연결 첫 턴 수신 실패 시 다시 시도하는 횟수. */
export const RECEIPT_RETRY_LIMIT = 1;
/** 재연결 중 쌓아 두는 사용자 오디오 프레임 상한(넘으면 오래된 것부터 버린다). */
export const PENDING_AUDIO_FRAME_LIMIT = 100;
/** 컨텍스트 압축 기준(구 앱 `LIVE_COMPRESSION_DEFAULT`, 12k/6k). A/B 플래그는 가져오지 않는다. */
export const LIVE_COMPRESSION = { trigger_tokens: 12_000, target_tokens: 6_000 } as const;

const PCM_IN_BYTES_PER_SEC = 16_000 * 2; // 16kHz 16-bit mono
const PCM_OUT_BYTES_PER_SEC = 24_000 * 2; // 24kHz 16-bit mono

export interface LiveSetup {
  instruction_text: string;
  resume_handle?: string;
  compression: { trigger_tokens: number; target_tokens: number };
}

export interface LiveSocketHandlers {
  onResumeHandle(handle: string): void;
  onGoAway(): void;
  /** Gemini `usageMetadata` 그대로(토큰 분해는 `liveCost`가 한다). */
  onUsage(usageMetadata: unknown): void;
  onAudio(pcm24k: Uint8Array): void;
  onTranscript(speaker: 'ai' | 'user', text: string): void;
  onTurnComplete(): void;
  /** 서버·네트워크가 닫았다(우리가 `close()`한 경우는 코어가 무시한다). */
  onClose(): void;
  onError(detail: string): void;
}

export interface LiveSocket {
  /** 소켓당 정확히 한 번 호출된다. 연결을 열고 setup을 보낸다. */
  init(setup: LiveSetup): Promise<void>;
  sendAudio(pcm16k: Uint8Array): void;
  sendText(text: string): void;
  close(): void;
}

export interface LiveTransport {
  /** 네트워크를 쓰지 않는 빈 소켓을 만든다. 연결은 `init`에서 한다. */
  connect(handlers: LiveSocketHandlers): LiveSocket;
}

export interface LiveEngineCoreDeps {
  transport: LiveTransport;
  clock: Clock;
  rates?: LiveRates;
  /** 재연결 시도 사이 대기(실패 횟수 전달). 기본은 대기 없음. 운영은 `requestWait`로 짧게 쉰다. */
  backoff?: (failedAttempts: number) => Promise<void>;
}

type ErrorCode = Extract<LiveEvent, { type: 'error' }>['code'];

interface ReceiptState {
  phase: ReceiptPhase;
  retries: number;
}

export class LiveEngineCore implements LiveEngine {
  private readonly transport: LiveTransport;
  private readonly clock: Clock;
  private readonly rates: LiveRates;
  private readonly backoff: (failedAttempts: number) => Promise<void>;
  private readonly listeners: Array<(e: LiveEvent) => void> = [];
  private readonly pendingAudio: Uint8Array[] = [];
  private readonly tracker: LiveCostTracker;

  private instruction: BuiltInstruction | null = null;
  private startedMs = 0;
  private socket: LiveSocket | null = null;
  private connId = 0;
  private resumeHandle: string | undefined;
  private turnOpen = false;
  private turnPrompt: number | null = null;
  private turnPromptRecorded = false;
  private firstTurnOfSocket = true;
  private goAwayPending = false;
  private resuming = false;
  private receipt: ReceiptState | null = null;
  private terminalReason: EndReason | null = null;
  private closing = false;
  private reconnected = false;
  private resumeQueued = false;
  private lastErrorDetail = '';
  private finished: { usage: LiveUsageTotal; end_reason: EndReason; cost_usd: number } | null = null;
  private tail: Promise<void> = Promise.resolve();

  constructor(deps: LiveEngineCoreDeps) {
    this.transport = deps.transport;
    this.clock = deps.clock;
    this.rates = deps.rates ?? PRICING_RATES;
    this.backoff = deps.backoff ?? (() => Promise.resolve());
    this.tracker = createLiveCostTracker(this.rates);
  }

  onEvent(handler: (e: LiveEvent) => void): void {
    this.listeners.push(handler);
  }

  async start(session: LiveSessionInfo, instruction: BuiltInstruction): Promise<LiveStreamHandle> {
    if (this.instruction) {
      throw new Error('LiveEngine.start: already started (one engine per call)');
    }
    this.instruction = instruction;
    this.startedMs = this.clock.now().getTime();
    this.resumeHandle = session.resume_handle;
    this.receipt = { phase: 'first_turn', retries: 0 };
    try {
      await this.openSocket();
    } catch (error) {
      // 첫 연결 실패는 이벤트가 아니라 호출 실패다(통화는 connecting → failed, 호출자가 처리).
      this.closing = true;
      throw new Error(`live connect failed: ${errorDetail(error)}`);
    }
    // 킥오프(첫 인사 유도)는 새 통화의 첫 연결에서만 보낸다. 재개된 세션은 맥락이 이어진다.
    if (session.resume_handle === undefined) {
      this.socket?.sendText(instruction.kickoff_text);
    }
    return {
      sendAudio: (pcm16k) => {
        this.sendAudio(pcm16k);
      },
      injectText: async (turn) => {
        if (this.finished || this.terminalReason !== null || this.resuming || !this.socket) {
          throw new Error('live_not_connected');
        }
        this.socket.sendText(turn.text);
      },
    };
  }

  async end(reason: EndReason): Promise<{ usage: LiveUsageTotal; end_reason: EndReason; cost_usd: number }> {
    if (this.finished) return this.finished;
    this.closing = true;
    await this.settled();
    this.closeSocket();
    const { usage, cost_usd } = this.tracker.finalize();
    // 엔진이 먼저 종료 사유를 정했으면(수신 실패·재연결 소진 등) 그 사유가 이긴다.
    this.finished = { usage, end_reason: this.terminalReason ?? reason, cost_usd };
    return this.finished;
  }

  /** 진행 중인 재연결·판정 처리가 끝날 때까지 기다린다(시험과 `end`용). */
  async settled(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.tail;
      await current;
    } while (current !== this.tail);
  }

  // --- 내부 ---

  private emit(event: LiveEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 리스너 예외가 엔진 상태를 깨지 않게 삼킨다(소켓 콜백 안에서 터지면 처리되지 않은 예외가 된다).
      }
    }
  }

  private offsetMs(): number {
    return this.clock.now().getTime() - this.startedMs;
  }

  private schedule(task: () => Promise<void>): void {
    this.tail = this.tail.then(task).catch(() => undefined);
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // 이미 닫힌 소켓
      }
    }
  }

  private async openSocket(): Promise<void> {
    this.closeSocket();
    const id = ++this.connId;
    const socket = this.transport.connect(this.bindHandlers(id));
    this.socket = socket;
    this.turnOpen = false;
    this.turnPrompt = null;
    this.turnPromptRecorded = false;
    this.firstTurnOfSocket = true;
    const instruction = this.instruction as BuiltInstruction;
    try {
      await socket.init({
        instruction_text: instruction.text,
        ...(this.resumeHandle !== undefined ? { resume_handle: this.resumeHandle } : {}),
        compression: LIVE_COMPRESSION,
      });
    } catch (error) {
      if (this.socket === socket) this.socket = null;
      try {
        socket.close();
      } catch {
        // 열리지 못한 소켓
      }
      throw error;
    }
  }

  private bindHandlers(id: number): LiveSocketHandlers {
    const current = (): boolean => id === this.connId && !this.closing && this.terminalReason === null;
    return {
      onResumeHandle: (handle) => {
        if (id === this.connId) this.resumeHandle = handle;
      },
      onGoAway: () => {
        if (!current()) return;
        this.goAwayPending = true;
        if (!this.turnOpen) this.requestResume(false);
      },
      onUsage: (raw) => {
        if (!current()) return;
        this.turnOpen = true;
        this.tracker.observeUsage(raw);
        const promptTokenCount = promptTokenCountOf(raw);
        if (promptTokenCount !== null) {
          this.turnPrompt = promptTokenCount;
          // 압축 횟수는 턴의 첫 프롬프트 값으로 바로 센다(usage 이벤트가 최신 값을 싣도록).
          if (!this.turnPromptRecorded) {
            this.turnPromptRecorded = true;
            this.tracker.recordTurnPrompt(promptTokenCount, { afterReconnect: this.firstTurnOfSocket && this.reconnected });
          }
        }
        const snap = this.tracker.snapshot();
        this.emit({
          type: 'usage',
          prompt_token_count: promptTokenCount,
          total_tokens: snap.total_tokens,
          compressions: snap.compressions,
          peak_prompt: snap.peak_prompt,
        });
      },
      onAudio: (pcm24k) => {
        if (!current()) return;
        this.turnOpen = true;
        this.tracker.addAudioOutSec(pcm24k.byteLength / PCM_OUT_BYTES_PER_SEC);
        this.emit({ type: 'audio', pcm24k });
      },
      onTranscript: (speaker, text) => {
        if (!current()) return;
        this.turnOpen = true;
        this.emit({ type: 'live_transcript', speaker, text, offset_ms: this.offsetMs() });
      },
      onTurnComplete: () => {
        if (!current()) return;
        this.handleTurnComplete();
      },
      onClose: () => {
        if (!current()) return;
        // 서버·네트워크가 먼저 닫았다. 턴 중이어도 소켓이 이미 없으니 바로 핸들로 재개를 시도한다.
        this.socket = null;
        this.requestResume(true);
      },
      onError: (detail) => {
        if (!current()) return;
        // 오류 뒤에는 보통 close가 따라온다. 재개는 close가 맡고, 여기서는 상태를 바꾸지 않는다.
        this.lastErrorDetail = detail;
      },
    };
  }

  private handleTurnComplete(): void {
    this.turnOpen = false;
    this.tracker.commitTurn();
    const promptTokenCount = this.turnPrompt;
    this.turnPrompt = null;
    this.turnPromptRecorded = false;
    this.firstTurnOfSocket = false;
    this.emit({ type: 'turn_complete', offset_ms: this.offsetMs() });

    if (this.receipt) {
      const instruction = this.instruction as BuiltInstruction;
      const verdict = checkInstructionReceipt({ promptTokenCount, instructionTokens: instruction.tokens });
      if (verdict.ok) {
        this.receipt = null;
      } else if (this.receipt.phase === 'reconnect_first_turn' && this.receipt.retries < RECEIPT_RETRY_LIMIT) {
        this.receipt.retries += 1;
        this.requestResume(true);
        return;
      } else {
        this.terminate('instruction_missing', `receipt_${verdict.status}:prompt=${promptTokenCount ?? 'null'}:instruction=${instruction.tokens}`);
        return;
      }
    }
    if (this.goAwayPending) {
      this.requestResume(false);
    }
  }

  /**
   * 재개를 한 번만 예약한다(같은 틈에 goAway와 턴 끝이 겹쳐도 재연결은 한 번).
   * `force`가 아니면(goAway) 실행 시점에 턴이 열려 있으면 미루고, 턴 끝에서 다시 요청된다.
   */
  private requestResume(force: boolean): void {
    if (this.resumeQueued) return;
    this.resumeQueued = true;
    this.schedule(async () => {
      this.resumeQueued = false;
      if (!force && this.turnOpen) return;
      await this.resume();
    });
  }

  private async resume(): Promise<void> {
    if (this.closing || this.terminalReason !== null) return;
    this.goAwayPending = false;
    if (this.resumeHandle === undefined) {
      this.terminate('engine_error', this.lastErrorDetail || 'no_resume_handle');
      return;
    }
    this.resuming = true;
    this.closeSocket();
    this.tracker.markReconnect();
    let failures = 0;
    for (;;) {
      if (this.closing) {
        this.resuming = false;
        return;
      }
      try {
        await this.openSocket();
        break;
      } catch (error) {
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_RECONNECT_FAILURES) {
          this.resuming = false;
          this.terminate('reconnect_exhausted', `failures=${failures}:${errorDetail(error)}`);
          return;
        }
        await this.backoff(failures);
      }
    }
    this.resuming = false;
    if (this.closing) {
      this.closeSocket();
      return;
    }
    this.reconnected = true;
    // 재연결 첫 턴 수신 검증. 재시도 중이면 재시도 횟수를 이어 간다.
    this.receipt = { phase: 'reconnect_first_turn', retries: this.receipt?.retries ?? 0 };
    this.emit({ type: 'resumed', attempt: failures + 1 });
    const frames = this.pendingAudio.splice(0);
    for (const frame of frames) this.forwardAudio(frame);
  }

  private terminate(code: ErrorCode, detail: string): void {
    if (this.terminalReason !== null) return;
    this.terminalReason = code;
    this.closeSocket();
    this.emit({ type: 'error', code, detail });
  }

  private sendAudio(pcm16k: Uint8Array): void {
    if (this.finished || this.terminalReason !== null || this.closing) return;
    if (this.resuming || !this.socket) {
      this.pendingAudio.push(pcm16k);
      if (this.pendingAudio.length > PENDING_AUDIO_FRAME_LIMIT) this.pendingAudio.shift();
      return;
    }
    this.forwardAudio(pcm16k);
  }

  private forwardAudio(pcm16k: Uint8Array): void {
    if (!this.socket) return;
    this.tracker.addAudioInSec(pcm16k.byteLength / PCM_IN_BYTES_PER_SEC);
    this.socket.sendAudio(pcm16k);
  }
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
